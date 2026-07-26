import fs from 'node:fs/promises';
import path from 'node:path';
import * as z from 'zod';

import type { Logger } from '../util/logger.js';
import { cctalkHome } from '../util/paths.js';
import { unionRoots } from './resolve.js';
import {
  CONTACT_ID_PATTERN,
  ContactSchema,
  type Config,
  type ContactConfig,
  type ContactRole,
} from './schema.js';

/**
 * The runtime allowlist overlay — `/allow`, `/deny`, `/who` (ADR-033).
 *
 * ## Why an overlay and not "edit the config file"
 *
 * The config is hand-written JSONC full of comments the owner wrote for
 * himself. A daemon that rewrote it would either destroy those comments or need
 * a comment-preserving JSONC writer, and either way the file would stop being
 * something a human owns. So contacts added from chat go in a separate,
 * machine-owned file — `~/.cctalk/allowlist.json` — and are merged over the
 * config at load time.
 *
 * ## Which side wins: **the config file, always**
 *
 * The overlay may only ever *add* an id the config does not mention. It can
 * never change a configured contact's role or roots, and `/deny` refuses to
 * touch one. Two reasons, both about what a compromised or careless chat
 * message can do:
 *
 *  - the config is the artefact a human reviews; if a chat command could
 *    override it, reading it would no longer tell you who has access;
 *  - the failure modes of the other choice are terminal — `/deny` on the owner
 *    locks you out of your own bridge with no way back except editing the file
 *    you were trying to avoid editing.
 *
 * `/who` labels every entry with its source so this is visible, not folklore.
 *
 * ## Effective immediately
 *
 * `resolveContact()` reads `config.contacts`, so an add mutates that array in
 * place *and* persists the overlay. No restart, no reload, no second source of
 * truth to fall out of sync — the file is a durability mechanism, not the
 * lookup path.
 */

export const ALLOWLIST_OVERLAY_FILENAME = 'allowlist.json';

/** `~/.cctalk/allowlist.json`, honouring `$CCTALK_HOME`. */
export function allowlistOverlayPath(): string {
  return path.join(cctalkHome(), ALLOWLIST_OVERLAY_FILENAME);
}

const OverlayFileSchema = z.object({
  version: z.literal(1).default(1),
  contacts: z.array(ContactSchema).default([]),
});

/** One row of `/who`. */
export interface ContactListing {
  id: string;
  name: string;
  role: ContactRole;
  enabled: boolean;
  roots: string[];
  /** `config` = the JSONC file (authoritative); `overlay` = added with /allow. */
  source: 'config' | 'overlay';
}

export type AllowlistAddResult =
  | { status: 'added'; entry: ContactListing }
  | { status: 'exists'; entry: ContactListing }
  | { status: 'rejected'; reason: string };

export type AllowlistRemoveResult =
  | { status: 'removed'; entry: ContactListing }
  | { status: 'absent'; id: string }
  | { status: 'refused'; reason: string };

/**
 * What `/allow`, `/deny` and `/who` are allowed to do.
 *
 * A port, like `CommandHost` itself: the commands never see the file, the
 * config object or the merge rule, so "add a command" cannot turn into "edit
 * config loading".
 */
export interface AllowlistAdmin {
  /** Every effective contact, config first, each tagged with its source. */
  list(): ContactListing[];
  add(input: { id: string; name: string; role: ContactRole }): Promise<AllowlistAddResult>;
  remove(id: string): Promise<AllowlistRemoveResult>;
  /** Where the overlay lives. Shown by `/who` so the file is discoverable. */
  readonly overlayPath: string;
}

// ---------------------------------------------------------------------------
// Id normalisation
// ---------------------------------------------------------------------------

/**
 * Country code assumed for a bare 10-digit number.
 *
 * The owner's locale. A wrong guess is silent and total — the id simply never
 * matches an inbound `senderId` and the contact is deaf — so **every reply says
 * exactly which id was added**, which turns a wrong assumption into something
 * you notice in the same breath rather than a week later.
 */
export const ASSUMED_COUNTRY_CODE = '91';

/** Shortest/longest plausible E.164 subscriber number, generously bounded. */
const MIN_DIGITS = 10;
const MAX_DIGITS = 15;

export interface NormalizedContactId {
  id: string;
  /** True when `ASSUMED_COUNTRY_CODE` was prepended to a bare local number. */
  assumedCountryCode: boolean;
}

/**
 * Turn what a human typed into the `<channel>:<digits>` form `resolveContact`
 * matches. Get this wrong and `/allow` silently does nothing at all.
 *
 * Accepted:
 *   `whatsapp:919XXXXXXXXX`  explicit id, used verbatim
 *   `919XXXXXXXXX`           digits with a country code
 *   `+91 9XXXX XXXXX`        punctuation and spaces stripped
 *   `9XXXXXXXXX`             bare 10 digits -> `ASSUMED_COUNTRY_CODE` prepended
 *   `09XXXXXXXXX`            national trunk prefix dropped
 *   `0091 9XXXXXXXXX`        international prefix dropped
 *
 * `channel` is the channel the command arrived on, so `/allow 9XXXXXXXXX` from
 * WhatsApp adds a WhatsApp contact without anyone typing a prefix.
 */
export function normalizeContactId(raw: string, channel: string): NormalizedContactId | undefined {
  const trimmed = raw.trim();
  if (trimmed === '') return undefined;

  // An explicit `<channel>:<id>` is taken at face value — the person was
  // specific, and a non-phone channel's ids are none of our business.
  if (trimmed.includes(':')) {
    const [prefix = '', ...rest] = trimmed.split(':');
    const id = `${prefix.toLowerCase()}:${rest.join(':')}`;
    return CONTACT_ID_PATTERN.test(id) ? { id, assumedCountryCode: false } : undefined;
  }

  // Reject anything that is not a phone number written in a human way, rather
  // than silently digit-stripping (say) an email address into a phone number.
  if (!/^[+(\d][\d\s().-]*$/.test(trimmed)) return undefined;

  let digits = trimmed.replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.length === MIN_DIGITS + 1 && digits.startsWith('0')) digits = digits.slice(1);

  let assumedCountryCode = false;
  if (digits.length === MIN_DIGITS) {
    digits = `${ASSUMED_COUNTRY_CODE}${digits}`;
    assumedCountryCode = true;
  }

  if (digits.length < MIN_DIGITS || digits.length > MAX_DIGITS) return undefined;
  return { id: `${channel}:${digits}`, assumedCountryCode };
}

/** `whatsapp:919XXXXXXXXX` -> `Guest 1234`, a name that is at least a hint. */
export function defaultContactName(id: string): string {
  const native = id.slice(id.indexOf(':') + 1);
  const tail = native.replace(/\D/g, '').slice(-4);
  return tail.length === 4 ? `Guest ${tail}` : 'Guest';
}

// ---------------------------------------------------------------------------
// Roots for a contact added from chat
// ---------------------------------------------------------------------------

/**
 * The roots a `/allow`-ed contact gets: **the owner's**, falling back to the
 * union of everyone's.
 *
 * `ContactSchema` requires at least one root, so there is no "none" option, and
 * inventing a narrower set from a chat message would be a lie in the mode this
 * bridge actually runs in: under `session.scope: "global"` every contact's
 * effective roots are the union anyway (ADR-030), so a "narrow" new contact
 * would read everything regardless and only *look* restricted.
 *
 * Reusing existing roots also keeps the project indexer honest — it is built
 * over `unionRoots(config)` once at startup, so a runtime contact that
 * introduced a *new* root would have a digest the index knows nothing about.
 *
 * The consequence is stated in the `/allow` reply and in `/who`: a contact added
 * from chat can read what the owner can read. To give someone less, put them in
 * the config file with `session.scope: "per-chat"`.
 */
export function rootsForNewContact(config: Config): string[] {
  const owner = config.contacts.find((c) => c.enabled && c.role === 'owner' && c.roots.length > 0);
  if (owner) return [...owner.roots];
  return unionRoots(config);
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

/**
 * Read the overlay. **Never throws**: a missing file is the normal case, and a
 * corrupt one must degrade to "no extra contacts" rather than stop the daemon.
 * That is the opposite of the config file's fail-loud rule (ADR-008) on
 * purpose — this file is machine-written, so a parse failure is our bug, and
 * refusing to boot over it would lock the owner out of the bridge that could
 * tell him about it.
 */
export async function loadOverlay(file: string, logger: Logger): Promise<ContactConfig[]> {
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') logger.warn({ err, file }, 'could not read the allowlist overlay');
    return [];
  }

  try {
    const parsed = OverlayFileSchema.safeParse(JSON.parse(text));
    if (!parsed.success) {
      logger.error({ file, issues: parsed.error.issues.length }, 'allowlist overlay is invalid; ignoring it');
      return [];
    }
    return parsed.data.contacts;
  } catch (err) {
    logger.error({ err, file }, 'allowlist overlay is not valid JSON; ignoring it');
    return [];
  }
}

/** Write the overlay atomically (tmp + rename), creating `~/.cctalk` if needed. */
export async function saveOverlay(file: string, contacts: ContactConfig[]): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const body = `${JSON.stringify({ version: 1, contacts }, null, 2)}\n`;
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, body, 'utf8');
  await fs.rename(tmp, file);
}

// ---------------------------------------------------------------------------
// The live allowlist
// ---------------------------------------------------------------------------

export interface RuntimeAllowlistOptions {
  config: Config;
  logger: Logger;
  /** Overlay file. Defaults to `~/.cctalk/allowlist.json`. */
  file?: string;
  /** Persistence seam. Tests pass an in-memory writer so nothing touches disk. */
  persist?: (contacts: ContactConfig[]) => Promise<void>;
  /** Read seam, paired with `persist`. */
  read?: () => Promise<ContactConfig[]>;
}

export class RuntimeAllowlist implements AllowlistAdmin {
  readonly overlayPath: string;

  readonly #config: Config;
  readonly #logger: Logger;
  readonly #persist: (contacts: ContactConfig[]) => Promise<void>;
  readonly #read: () => Promise<ContactConfig[]>;
  /**
   * Ids that came from the config file, snapshotted at construction — i.e.
   * before `load()` merges anything. This is what makes "config wins" decidable
   * forever after, even though both kinds of contact live in one array.
   */
  readonly #fromConfig: ReadonlySet<string>;

  constructor(opts: RuntimeAllowlistOptions) {
    this.#config = opts.config;
    this.#logger = opts.logger;
    this.overlayPath = opts.file ?? allowlistOverlayPath();
    this.#persist = opts.persist ?? ((contacts) => saveOverlay(this.overlayPath, contacts));
    this.#read = opts.read ?? (() => loadOverlay(this.overlayPath, this.#logger));
    this.#fromConfig = new Set(opts.config.contacts.map((c) => c.id));
  }

  /**
   * Merge the persisted overlay into the live config. Call once at startup,
   * before anything reads `config.contacts`.
   */
  async load(): Promise<number> {
    const stored = await this.#read();
    let merged = 0;
    for (const contact of stored) {
      if (this.#fromConfig.has(contact.id)) {
        this.#logger.warn(
          { id: contact.id },
          'allowlist overlay names a contact that is also in the config file; the config file wins',
        );
        continue;
      }
      if (this.#config.contacts.some((c) => c.id === contact.id)) continue;
      this.#config.contacts.push(contact);
      merged += 1;
    }
    if (merged > 0) this.#logger.info({ merged, file: this.overlayPath }, 'merged the allowlist overlay');
    return merged;
  }

  list(): ContactListing[] {
    return this.#config.contacts.map((c) => this.#listing(c));
  }

  async add(input: { id: string; name: string; role: ContactRole }): Promise<AllowlistAddResult> {
    if (!CONTACT_ID_PATTERN.test(input.id)) {
      return { status: 'rejected', reason: `"${input.id}" is not a valid contact id` };
    }

    // The same cross-check `ConfigSchema` does: a contact on a channel with no
    // config block can never receive anything, so accepting it would be a
    // silent no-op dressed up as success.
    const channel = input.id.slice(0, input.id.indexOf(':'));
    if (!Object.prototype.hasOwnProperty.call(this.#config.channels, channel)) {
      return {
        status: 'rejected',
        reason: `there is no "${channel}" channel configured, so that contact could never reach me`,
      };
    }

    const existing = this.#config.contacts.find((c) => c.id === input.id);
    if (existing) return { status: 'exists', entry: this.#listing(existing) };

    const roots = rootsForNewContact(this.#config);
    if (roots.length === 0) {
      return { status: 'rejected', reason: 'no configured contact has a root directory to copy' };
    }

    // Validated exactly like a config-authored contact: one schema, so a
    // runtime entry can never be a shape the file could not have held.
    const parsed = ContactSchema.safeParse({
      id: input.id,
      name: input.name,
      role: input.role,
      roots,
      enabled: true,
      notes: 'added at runtime with /allow',
    });
    if (!parsed.success) {
      return { status: 'rejected', reason: parsed.error.issues.map((i) => i.message).join('; ') };
    }

    this.#config.contacts.push(parsed.data);
    await this.#save();
    return { status: 'added', entry: this.#listing(parsed.data) };
  }

  async remove(id: string): Promise<AllowlistRemoveResult> {
    if (this.#fromConfig.has(id)) {
      return {
        status: 'refused',
        reason:
          `${id} comes from the config file, which always wins over anything added here. ` +
          'Remove it there and restart.',
      };
    }

    const index = this.#config.contacts.findIndex((c) => c.id === id);
    const contact = this.#config.contacts[index];
    if (index === -1 || !contact) return { status: 'absent', id };

    // Never leave a bridge with nobody who can administer it: /allow, /deny,
    // /who and /reindex are all owner-only, so removing the last owner would be
    // unrecoverable from chat.
    const owners = this.#config.contacts.filter((c) => c.enabled && c.role === 'owner');
    if (contact.role === 'owner' && owners.length <= 1) {
      return { status: 'refused', reason: 'that is the only owner — removing them would lock everyone out' };
    }

    const entry = this.#listing(contact);
    this.#config.contacts.splice(index, 1);
    await this.#save();
    return { status: 'removed', entry };
  }

  async #save(): Promise<void> {
    await this.#persist(this.#config.contacts.filter((c) => !this.#fromConfig.has(c.id)));
  }

  #listing(contact: ContactConfig): ContactListing {
    return {
      id: contact.id,
      name: contact.name,
      role: contact.role,
      enabled: contact.enabled,
      roots: [...contact.roots],
      source: this.#fromConfig.has(contact.id) ? 'config' : 'overlay',
    };
  }
}
