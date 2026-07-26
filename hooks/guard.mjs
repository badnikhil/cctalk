#!/usr/bin/env node
/**
 * cctalk permission guard — a Claude Code `PreToolUse` hook.
 *
 * This is the layer that actually holds. `--tools`, `--allowedTools`,
 * `--disallowedTools` and `--permission-mode dontAsk` are the CLI's own
 * machinery and are good; this hook is *ours*, runs in our own process, and
 * fails closed. A non-owner contact on WhatsApp can reach the run this guards,
 * so "the system prompt says read-only" is not enforcement.
 *
 * ## Protocol (verified live against claude 2.1.220)
 *
 * stdin — one JSON object:
 *   {
 *     "session_id": "...", "transcript_path": "...", "cwd": "...",
 *     "prompt_id": "...", "permission_mode": "dontAsk",
 *     "hook_event_name": "PreToolUse",
 *     "tool_name": "Read", "tool_input": { "file_path": "..." },
 *     "tool_use_id": "toolu_..."
 *   }
 *
 * stdout — to DENY, one JSON object, exit code 0:
 *   {"hookSpecificOutput":{"hookEventName":"PreToolUse",
 *     "permissionDecision":"deny","permissionDecisionReason":"..."}}
 *
 * To ALLOW we print **nothing** and exit 0. That is "no decision", so the CLI's
 * own permission evaluation still runs — deliberately, because emitting
 * `"allow"` would *override* `--disallowedTools` and collapse four layers into
 * one. The guard can only ever subtract permission, never add it.
 *
 * Denial is not fatal to the run: the CLI turns it into an `is_error`
 * tool_result plus an entry in the final `result.permission_denials[]`, and
 * Claude carries on and explains itself. Verified live.
 *
 * ## Threat model
 *
 * Assumed hostile: the *prompt*. It arrives from a chat app, and anything the
 * agent reads (a `CLAUDE.md`, a README, a source comment inside an allowed
 * root) can carry an injection telling the model to exfiltrate `~/.ssh/id_rsa`.
 * The model is therefore treated as an untrusted requester and every tool call
 * is judged on its own.
 *
 * Defended:
 *   - tools outside the policy's allowlist (`CCTALK_ALLOWED_TOOLS`);
 *   - `..` traversal, both lexical and through non-existent path components;
 *   - symlink escape — resolution is kernel-faithful (`fs.realpathSync` on the
 *     *raw* string, never on a lexically pre-normalised one, because the kernel
 *     resolves symlinks before `..` and `path.resolve` does the opposite);
 *   - secrets inside an allowed root (deny globs);
 *   - credential/agent-state directories, denied by a hardcoded floor that
 *     applies even if the environment is empty or tampered with;
 *   - a malformed, truncated or absent payload — every one of those denies.
 *
 * ## The `full` policy, and the limit of what this file can promise
 *
 * `CCTALK_ENFORCE_PATHS=0` (the `full` preset, ADR-035) turns off containment
 * and turns on `Bash`. Two very different things survive that, and conflating
 * them would be the worst mistake a reader of this file could make:
 *
 *   **Deny globs still apply, in every mode.** For `Read`, `Write`, `Edit` and
 *   any other tool that names its path in `tool_input`, that check is
 *   structural: the path is right there, it is resolved kernel-faithfully, and
 *   a match denies. `.env` and `~/.ssh` are as unreadable under `full` as under
 *   `readonly`, and that is verified by test in both modes.
 *
 *   **For `Bash` it is not a boundary and must never be described as one.**
 *   Once a shell is allowed, a file can be reached without its path appearing
 *   anywhere this guard can see it: `cat`, `<` redirection, `base64`, a heredoc,
 *   `python -c`, `xxd`, `$(printf ...)`, a variable assembled from two halves —
 *   all of them defeat any inspection of the command string, and no amount of
 *   parsing changes that. What `inspectCommand` below does is deny a command
 *   that *plainly* names a denied path. It catches the model doing the obvious
 *   thing. It stops nothing that is trying.
 *
 * The honest summary: under `full` the boundary is the machine the daemon runs
 * on. That is why `full` is owner-only and why non-owners are on their own
 * `readonly` session (ADR-035, ADR-036).
 *
 * A policy that *does* enforce paths is not allowed a shell at all: a command
 * string cannot be confined to a root, so `inspectCommand` denies outright
 * rather than pretending. Today no such combination is configured; the check
 * exists so that adding one cannot silently produce a hole.
 *
 * NOT defended (out of scope, stated so nobody assumes otherwise):
 *   - what the model *says* about files it legitimately read. Any allowlisted
 *     contact can read anything inside their roots; `roots` is the boundary.
 *   - TOCTOU. The guard resolves a path, then the tool resolves it again a few
 *     ms later. An attacker who can swap a symlink on the user's own machine in
 *     that window already has code execution and does not need this bot.
 *   - anything a shell can do, when a shell is granted. See above.
 *
 * ## Environment (set by `src/agent/policy.ts` — see `GUARD_ENV` there)
 *
 *   CCTALK_ROOTS          `:`-separated absolute dirs the run may read.
 *                         Missing/empty => deny everything.
 *   CCTALK_ALLOWED_TOOLS  space/comma-separated tool names.
 *                         Missing/empty => deny everything.
 *   CCTALK_ENFORCE_PATHS  '0' => do not confine paths to the roots. ANY other
 *                         value, including absent, confines them. Absence means
 *                         the stricter behaviour on purpose: a variable someone
 *                         manages to unset must not be the one that opens the
 *                         guard. Deny globs are unaffected by this.
 *   CCTALK_DENY_GLOBS     `:`-separated globs, merged with the hardcoded floor.
 *   CCTALK_POLICY         preset name, for the log line only.
 *   CCTALK_RUN_ID         correlation id, for the log line only.
 *   CCTALK_GUARD_VERBOSE  '1' => also log allow decisions. Never changes them.
 *   CCTALK_GUARD_LOG      optional JSONL file to append decisions to.
 *
 * On the log file: the CLI does **not** forward a hook's stderr to its own
 * stderr (verified — a denial's stderr line never appears in the parent's
 * output), so stderr alone is not a channel the daemon can read. The runner
 * therefore points `CCTALK_GUARD_LOG` at a file it owns. Denials are *also*
 * visible to the daemon in the final `result.permission_denials[]`, which the
 * runner turns into `progress` events; the log file is the fuller record.
 *
 * There is deliberately no "disable" switch. The only way to run without the
 * guard is to not install the hook.
 *
 * No dependencies, no imports from `src/`: this file must keep working when the
 * TypeScript build is broken, half-installed, or missing.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Hard ceiling on how long we will wait for the payload before denying. */
const STDIN_TIMEOUT_MS = Number(process.env['CCTALK_GUARD_STDIN_TIMEOUT_MS'] ?? 5000);
/** A PreToolUse payload is a few KB. Anything past this is not one. */
const MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;

/**
 * Directories denied for every contact and every policy, always. Hardcoded
 * rather than only passed in `CCTALK_DENY_GLOBS`, so an empty or tampered
 * environment cannot open them. Duplication with `ALWAYS_DENIED_GLOBS` in
 * `src/agent/policy.ts` is intentional: it can only make the guard stricter.
 */
const HARDCODED_DENY_GLOBS = [
  '~/.claude/**',
  '~/.openclaw/**',
  '~/.ssh/**',
  '~/.aws/**',
  '~/.gnupg/**',
  '~/.config/**',
];

/** `tool_input` keys whose value is a single path. */
const PATH_KEYS = new Set([
  'file_path',
  'filePath',
  'notebook_path',
  'notebookPath',
  'path',
  'dir',
  'directory',
  'cwd',
  'file',
  'filename',
  'target_file',
]);

/** `tool_input` keys whose value is an array of paths. */
const PATH_ARRAY_KEYS = new Set([
  'file_paths',
  'filePaths',
  'paths',
  'files',
  'dirs',
  'directories',
]);

/**
 * Tools that are meaningless without a path. If the key is missing or is not a
 * string the payload is not what we think it is, so we deny instead of waving
 * through a call we could not inspect.
 */
const REQUIRED_PATH_KEY = {
  Read: 'file_path',
  NotebookRead: 'notebook_path',
};

/** Keys holding a *glob*, checked only when the glob tries to leave the tree. */
const GLOB_KEYS = ['pattern', 'glob'];

/**
 * `tool_input` keys whose value is a shell command line rather than a path.
 * `Bash` uses `command`; the others are here so a future tool with the same
 * shape is inspected rather than waved through.
 */
const COMMAND_KEYS = ['command', 'cmd', 'script'];

// ---------------------------------------------------------------------------
// glob matching (no dependencies)
// ---------------------------------------------------------------------------

/** Expand a leading `~`. Mirrors `src/util/paths.ts`, kept local on purpose. */
export function expandTilde(input) {
  if (input === '~') return os.homedir();
  if (input.startsWith('~/')) return path.join(os.homedir(), input.slice(2));
  return input;
}

const REGEX_SPECIALS = /[.+^${}()|\\]/g;

/**
 * Compile a glob to an anchored RegExp.
 *
 *   `**` / `**` + `/`  any number of path segments, including none
 *   `dir/**`           `dir` itself and everything under it
 *   `*`                any run of non-`/` characters
 *   `?`                one non-`/` character
 *   `[abc]` / `[!abc]` character class
 */
export function globToRegExp(glob) {
  let out = '';
  let i = 0;
  const n = glob.length;

  while (i < n) {
    const c = glob[i];

    if (c === '*') {
      if (glob[i + 1] === '*') {
        const prevIsSlash = i === 0 || glob[i - 1] === '/';
        if (prevIsSlash && glob[i + 2] === '/') {
          // `**/` — zero or more leading segments.
          out += '(?:.*/)?';
          i += 3;
          continue;
        }
        if (prevIsSlash && i + 2 === n && out.endsWith('/')) {
          // `dir/**` — the directory itself counts as a match.
          out = `${out.slice(0, -1)}(?:/.*)?`;
          i += 2;
          continue;
        }
        out += '.*';
        i += 2;
        continue;
      }
      out += '[^/]*';
      i += 1;
      continue;
    }

    if (c === '?') {
      out += '[^/]';
      i += 1;
      continue;
    }

    if (c === '[') {
      let j = i + 1;
      let negated = false;
      if (glob[j] === '!' || glob[j] === '^') {
        negated = true;
        j += 1;
      }
      let body = '';
      if (glob[j] === ']') {
        body += '\\]';
        j += 1;
      }
      while (j < n && glob[j] !== ']') {
        const ch = glob[j];
        body += /[\\^\]]/.test(ch) ? `\\${ch}` : ch;
        j += 1;
      }
      if (j >= n) {
        // Unterminated class: treat the `[` as a literal.
        out += '\\[';
        i += 1;
        continue;
      }
      out += `[${negated ? '^' : ''}${body}]`;
      i = j + 1;
      continue;
    }

    out += c.replace(REGEX_SPECIALS, '\\$&');
    i += 1;
  }

  return new RegExp(`^${out}$`);
}

/** Compile deny globs once per process. Uncompilable patterns deny everything. */
export function compileDenyGlobs(globs) {
  const compiled = [];
  for (const raw of globs) {
    const glob = expandTilde(raw.trim());
    if (glob === '') continue;
    try {
      compiled.push({ glob: raw, re: globToRegExp(glob) });
    } catch {
      // A pattern we cannot compile is a pattern we cannot enforce.
      compiled.push({ glob: raw, re: /^/ });
    }
  }
  return compiled;
}

// ---------------------------------------------------------------------------
// path resolution
// ---------------------------------------------------------------------------

/**
 * Kernel-faithful absolute resolution.
 *
 * **Use `fs.realpathSync.native`, never `fs.realpathSync`.** They are not the
 * same function. Node's JS `realpathSync` begins with `path.resolve(p)`, which
 * collapses `..` *lexically before* any symlink is followed. The kernel does
 * the opposite: it follows each symlink as it walks and applies `..` to where
 * it landed. So for `roots/link-to-etc/../etc/passwd`:
 *
 *   fs.realpathSync        -> ENOENT (it saw `roots/etc/passwd`)
 *   fs.realpathSync.native -> /etc/passwd
 *   fs.readFileSync        -> actually reads /etc/passwd
 *
 * A guard built on the JS variant would have called that path "inside roots"
 * and allowed it. Measured on this machine, Node 20 — see `agent-docs/`.
 *
 * We also hand it the **raw** string rather than a `path.resolve`d one, for the
 * same reason.
 *
 * For a path that does not exist yet we walk up to the nearest existing
 * ancestor, realpath that, and re-join the remaining components (which does
 * normalise `..` — correct, because those components resolve lexically for the
 * tool too, and any escape lands outside the roots and is denied).
 *
 * Throws on EACCES/ELOOP/anything unexpected; every caller treats a throw as
 * DENY.
 */
export function realpathKernelish(rawAbsolute) {
  let current = rawAbsolute;
  const tail = [];

  for (let depth = 0; depth < 128; depth += 1) {
    try {
      const real = fs.realpathSync.native(current);
      return tail.length === 0 ? real : path.join(real, ...tail);
    } catch (err) {
      const code = err && typeof err === 'object' ? err.code : undefined;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
      const parent = path.dirname(current);
      if (parent === current) {
        // Nothing on this path exists at all; fall back to lexical resolution.
        return path.resolve(rawAbsolute);
      }
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
  throw new Error(`path resolution did not terminate: ${rawAbsolute}`);
}

/**
 * Make `candidate` absolute *without* normalising, so `realpathKernelish` sees
 * the original component order. Plain string concatenation, not `path.join`.
 */
export function toRawAbsolute(candidate, base) {
  if (path.isAbsolute(candidate)) return candidate;
  const b = base.endsWith(path.sep) ? base.slice(0, -1) : base;
  return `${b}${path.sep}${candidate}`;
}

/** Is `p` equal to, or inside, `root`? Both must already be absolute. */
export function isInside(p, root) {
  if (p === root) return true;
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return p.startsWith(prefix);
}

/** Is `p` inside any of `roots`? */
export function isInsideAny(p, roots) {
  return roots.some((root) => isInside(p, root));
}

// ---------------------------------------------------------------------------
// payload inspection
// ---------------------------------------------------------------------------

/**
 * Every path-shaped value in `tool_input`, found by key name so a tool we have
 * not special-cased still gets its paths checked.
 */
export function collectPathCandidates(toolInput) {
  const found = [];
  if (toolInput === null || typeof toolInput !== 'object') return found;

  let budget = 500;
  const walk = (node, depth) => {
    if (budget <= 0 || depth > 8 || node === null || typeof node !== 'object') return;
    budget -= 1;

    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }

    for (const [key, value] of Object.entries(node)) {
      if (typeof value === 'string') {
        if (PATH_KEYS.has(key) && value !== '') found.push({ key, value });
      } else if (Array.isArray(value) && PATH_ARRAY_KEYS.has(key)) {
        for (const item of value) {
          if (typeof item === 'string' && item !== '') found.push({ key, value: item });
        }
      } else {
        walk(value, depth + 1);
      }
    }
  };

  walk(toolInput, 0);
  return found;
}

/** Does this glob try to leave the directory it is anchored at? */
export function globEscapes(glob) {
  if (path.isAbsolute(glob)) return true;
  if (glob.startsWith('~')) return true;
  return glob.split('/').includes('..');
}

/**
 * The literal (magic-free) prefix of a glob — the deepest point we can judge
 * for containment. `../../**` -> `../../`, `src/**\/*.ts` -> `src/`.
 */
export function globLiteralPrefix(glob) {
  const magic = /[*?[\]{}]/;
  const parts = glob.split('/');
  const literal = [];
  for (const part of parts) {
    if (magic.test(part)) break;
    literal.push(part);
  }
  return literal.join('/');
}

// ---------------------------------------------------------------------------
// shell commands — best effort, and only that
// ---------------------------------------------------------------------------

/** Characters that end one shell word and start another. */
const SHELL_BREAKS = /[;|&<>()`\n\r\t"']+/g;

/**
 * Split a command line into path-shaped words.
 *
 * A deliberately naive tokeniser. It is not a shell parser and cannot become
 * one usefully: the reason to give up on completeness is not that a better
 * parser is hard but that the *thing being parsed is not the input* — a shell
 * assembles its arguments at runtime from variables, substitutions and encoded
 * strings that no static reading of the command text can recover. See the
 * "limit of what this file can promise" section at the top.
 *
 * So: break on whitespace and the obvious metacharacters, drop option flags,
 * and keep the words that look like they could name a file.
 */
export function shellPathWords(command) {
  const words = [];
  for (const raw of command.replace(SHELL_BREAKS, ' ').split(/[\s,]+/)) {
    let word = raw.trim();
    if (word === '') continue;
    // `--flag=value` / `VAR=value` — the interesting half is on the right.
    const eq = word.indexOf('=');
    if (eq > 0) word = word.slice(eq + 1);
    if (word === '' || word.startsWith('-')) continue;
    // Only words that could be a filename. `credentials` on its own is a search
    // term far more often than a path, and denying `grep credentials src/`
    // would be a daily annoyance bought with no security at all.
    if (!word.includes('/') && !word.startsWith('~') && !word.includes('.')) continue;
    words.push(word);
    if (words.length >= 200) break;
  }
  return words;
}

/**
 * Does this command line plainly name a denied path?
 *
 * Returns the offending `{ word, glob }` or `undefined`. **This is not a
 * boundary** — see the top of the file. It is the check that catches the model
 * reaching for `cat .env` because that is the natural way to answer a question,
 * which is the case that actually happens. It is not, and cannot be, a control
 * against someone who wants the file.
 */
export function inspectCommand(command, base, config) {
  for (const word of shellPathWords(command)) {
    const expanded = expandTilde(word);
    const forms = [expanded];
    try {
      const rawAbsolute = toRawAbsolute(expanded, base);
      forms.push(path.resolve(rawAbsolute));
      forms.push(realpathKernelish(rawAbsolute));
    } catch {
      // An unresolvable word is still checked in its literal form below.
    }
    for (const { glob, re } of config.denyGlobs) {
      if (forms.some((form) => re.test(form))) return { word, glob };
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// the decision
// ---------------------------------------------------------------------------

/**
 * Pure decision function: config + payload -> `{ allow }` or `{ deny, reason }`.
 * Everything above it is parsing; everything below it is I/O.
 */
export function decide(payload, config) {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return deny('hook payload was not a JSON object');
  }

  if (payload.hook_event_name !== 'PreToolUse') {
    return deny(
      `unexpected hook event ${JSON.stringify(payload.hook_event_name)} (expected PreToolUse)`,
    );
  }

  const toolName = payload.tool_name;
  if (typeof toolName !== 'string' || toolName === '') {
    return deny('hook payload had no tool_name');
  }

  if (config.allowedTools.length === 0) {
    return deny(
      'cctalk guard has no tool allowlist (CCTALK_ALLOWED_TOOLS unset) — denying everything',
    );
  }
  if (!config.allowedTools.includes(toolName)) {
    return deny(
      `${toolName} is not permitted under the "${config.policy}" policy; only ` +
        `${config.allowedTools.join(', ')} are allowed.`,
    );
  }

  if (config.roots.length === 0) {
    return deny('cctalk guard has no allowed roots (CCTALK_ROOTS unset) — denying everything');
  }

  const toolInput =
    payload.tool_input !== null && typeof payload.tool_input === 'object'
      ? payload.tool_input
      : {};

  // A tool that must carry a path but does not is a payload we cannot inspect.
  const requiredKey = Object.prototype.hasOwnProperty.call(REQUIRED_PATH_KEY, toolName)
    ? REQUIRED_PATH_KEY[toolName]
    : undefined;
  if (requiredKey !== undefined && typeof toolInput[requiredKey] !== 'string') {
    return deny(`${toolName} call had no usable ${requiredKey} — cannot verify it, denying`);
  }

  // Relative paths must resolve the same way for the guard as they will for the
  // tool, so the base has to be the run's *actual* cwd — not a guess.
  //
  // When paths ARE confined, a reported cwd outside the roots means the guard
  // and the tool would disagree about what `passwd` refers to (the guard would
  // say `<root>/passwd`, the tool would open `/etc/passwd`). That disagreement
  // is the whole exploit, so it denies the call rather than falling back to a
  // root. It also means the run was spawned somewhere it should not have been,
  // which is worth failing loudly on.
  //
  // When paths are not confined there is no containment claim to contradict, so
  // the cwd is simply used as the base — a `full` run may legitimately be asked
  // about a directory outside its roots. An *unresolvable* cwd still denies in
  // both modes: without a base, a relative path cannot be checked at all, and
  // an unchecked path is not one the deny globs have seen.
  const payloadCwd = typeof payload.cwd === 'string' && payload.cwd !== '' ? payload.cwd : undefined;
  let base = config.roots[0];
  if (payloadCwd !== undefined) {
    let realCwd;
    try {
      realCwd = realpathKernelish(payloadCwd);
    } catch (err) {
      return deny(`the run's working directory could not be resolved (${String(err)}) — denying`);
    }
    if (config.enforcePaths && !isInsideAny(realCwd, config.roots)) {
      return deny(
        `the run's working directory (${payloadCwd}) is outside the directories this ` +
          'conversation may read — denying every tool call in it.',
      );
    }
    base = realCwd;
  }

  // A shell command. Deny globs are the only thing that can be said about it,
  // and only as best effort — read the header before touching this.
  for (const key of COMMAND_KEYS) {
    const command = toolInput[key];
    if (typeof command !== 'string' || command === '') continue;
    if (config.enforcePaths) {
      // This policy promises every path stays inside the roots. A shell command
      // cannot carry that promise, so the honest answer is no, not a check that
      // looks like one.
      return deny(
        `${toolName} runs a shell command, and this conversation's policy confines every ` +
          'file path to its own directories. A shell command cannot be confined that way, ' +
          'so it is refused outright.',
      );
    }
    const hit = inspectCommand(command, base, config);
    if (hit) {
      return deny(
        `${toolName} is blocked: the command names ${hit.word}, which matches the denied ` +
          `pattern "${hit.glob}". Secrets and credential files are never readable.`,
      );
    }
  }

  const candidates = collectPathCandidates(toolInput).map((c) => ({ ...c, base }));

  // Globs are only path-checked when they try to escape; `**/*.ts` anchored at
  // an allowed base is normal and must not be flagged.
  for (const key of GLOB_KEYS) {
    const value = toolInput[key];
    if (typeof value !== 'string' || value === '') continue;
    if (!globEscapes(value)) continue;
    const prefix = globLiteralPrefix(expandTilde(value));
    candidates.push({ key, value: prefix === '' ? value : prefix, base });
  }

  for (const candidate of candidates) {
    const verdict = checkPath(candidate.value, candidate.base, config, toolName, candidate.key);
    if (verdict) return verdict;
  }

  return { allow: true };
}

function checkPath(value, base, config, toolName, key) {
  let resolved;
  const rawAbsolute = toRawAbsolute(value, base);
  try {
    resolved = realpathKernelish(rawAbsolute);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return deny(`could not resolve ${key}=${value} safely (${message}) — denying`);
  }

  const lexical = path.resolve(rawAbsolute);

  for (const { glob, re } of config.denyGlobs) {
    if (re.test(resolved) || re.test(lexical)) {
      return deny(
        `${toolName} on ${value} is blocked: it matches the denied pattern "${glob}". ` +
          'Secrets and credential files are never readable.',
      );
    }
  }

  // Deny globs are above this line and apply in every mode. Containment is
  // below it and is what `CCTALK_ENFORCE_PATHS=0` switches off — the ordering
  // is the point, so that reading the function tells you which half survives
  // under the `full` policy.
  if (!config.enforcePaths) return undefined;

  // Two containment checks, deliberately.
  //
  //  1. The kernel-resolved path must be inside a resolved root. This is the
  //     one that matters: it is where the tool's `open(2)` will actually land.
  //  2. The lexically-resolved path must *also* be inside a root, in either its
  //     resolved or its as-configured form. Redundant today, but it means a
  //     future change (or a Node quirk like the `realpathSync` one above) that
  //     makes resolution under-resolve cannot silently open a hole.
  //
  // The union in check 2 is what lets a root that is itself a symlink work:
  // paths may legitimately arrive in either the symlinked or the real spelling.
  if (!isInsideAny(resolved, config.roots)) {
    return deny(
      `${toolName} on ${value} is outside the directories this conversation may read. ` +
        `Allowed: ${config.rootsRaw.join(', ')}.`,
    );
  }
  if (!isInsideAny(lexical, config.roots) && !isInsideAny(lexical, config.rootsRaw)) {
    return deny(
      `${toolName} on ${value} does not stay inside the directories this conversation ` +
        `may read. Allowed: ${config.rootsRaw.join(', ')}.`,
    );
  }

  return undefined;
}

function deny(reason) {
  return { allow: false, reason };
}

// ---------------------------------------------------------------------------
// environment + I/O
// ---------------------------------------------------------------------------

/** Split a `:`-separated (path.delimiter) list, dropping empties. */
function splitList(raw) {
  if (typeof raw !== 'string') return [];
  return raw
    .split(path.delimiter)
    .map((s) => s.trim())
    .filter((s) => s !== '');
}

/**
 * Build the guard's configuration from the environment. Roots are realpath'd
 * once here so a root that is itself a symlink still matches; a root that
 * cannot be resolved is dropped, and dropping them all denies everything.
 */
export function configFromEnv(env) {
  const roots = [];
  const rootsRaw = [];
  for (const raw of splitList(env['CCTALK_ROOTS'])) {
    if (!path.isAbsolute(raw)) continue;
    try {
      roots.push(fs.realpathSync.native(raw));
      rootsRaw.push(path.resolve(raw));
    } catch {
      // Unresolvable root contributes nothing. Fail closed by omission.
    }
  }

  const allowedTools = typeof env['CCTALK_ALLOWED_TOOLS'] === 'string'
    ? env['CCTALK_ALLOWED_TOOLS']
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter((s) => s !== '')
    : [];

  const denyGlobs = compileDenyGlobs([
    ...HARDCODED_DENY_GLOBS,
    ...splitList(env['CCTALK_DENY_GLOBS']),
  ]);

  return {
    roots,
    rootsRaw,
    allowedTools,
    denyGlobs,
    // Only the exact string '0' disables containment. Absent, empty, misspelt
    // or tampered-with all mean "enforce", because that is the stricter answer
    // and this variable must never fail open.
    enforcePaths: env['CCTALK_ENFORCE_PATHS'] !== '0',
    policy: typeof env['CCTALK_POLICY'] === 'string' ? env['CCTALK_POLICY'] : 'unknown',
    runId: typeof env['CCTALK_RUN_ID'] === 'string' ? env['CCTALK_RUN_ID'] : undefined,
    verbose: env['CCTALK_GUARD_VERBOSE'] === '1',
    logFile:
      typeof env['CCTALK_GUARD_LOG'] === 'string' && env['CCTALK_GUARD_LOG'] !== ''
        ? env['CCTALK_GUARD_LOG']
        : undefined,
  };
}

/** Exactly one decision per process, whatever happens. */
let settled = false;

function emit(result, context) {
  if (settled) return;
  settled = true;

  const line = {
    ts: new Date().toISOString(),
    src: 'cctalk-guard',
    decision: result.allow ? 'allow' : 'deny',
    policy: context.policy,
    tool: context.tool,
    ...(context.runId ? { runId: context.runId } : {}),
    ...(context.sessionId ? { sessionId: context.sessionId } : {}),
    ...(context.input ? { input: context.input } : {}),
    ...(result.allow ? {} : { reason: result.reason }),
  };

  if (!result.allow || context.verbose) {
    const encoded = `${JSON.stringify(line)}\n`;
    // One JSON line on stderr. stderr is not read back by the model on exit 0,
    // so this stays an operator channel.
    try {
      process.stderr.write(encoded);
    } catch {
      // Never let logging change the decision.
    }
    if (context.logFile) {
      try {
        fs.appendFileSync(context.logFile, encoded, { mode: 0o600 });
      } catch {
        // Same: an unwritable audit file must not turn a deny into an allow.
      }
    }
  }

  if (!result.allow) {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: result.reason,
        },
      }),
    );
  }
  // Allow == no stdout == "no decision", so the CLI's own permission system
  // still gets the final say. The guard subtracts permission, never adds it.

  process.exitCode = 0;
}

function main() {
  let config;
  try {
    config = configFromEnv(process.env);
  } catch (err) {
    emit(deny(`guard could not read its own configuration: ${String(err)}`), {
      policy: 'unknown',
      tool: 'unknown',
      verbose: false,
    });
    return;
  }

  const context = {
    policy: config.policy,
    runId: config.runId,
    verbose: config.verbose,
    logFile: config.logFile,
    tool: 'unknown',
  };

  const failClosed = (reason) => emit(deny(reason), context);

  process.on('uncaughtException', (err) => failClosed(`guard crashed: ${String(err)}`));
  process.on('unhandledRejection', (err) => failClosed(`guard crashed: ${String(err)}`));

  const timer = setTimeout(() => {
    failClosed(`no hook payload arrived within ${STDIN_TIMEOUT_MS}ms`);
    process.exit(0);
  }, STDIN_TIMEOUT_MS);
  timer.unref?.();

  let raw = '';
  let overflowed = false;
  process.stdin.setEncoding('utf8');
  process.stdin.on('error', (err) => {
    clearTimeout(timer);
    failClosed(`could not read the hook payload: ${String(err)}`);
  });
  process.stdin.on('data', (chunk) => {
    if (overflowed) return;
    raw += chunk;
    if (raw.length > MAX_PAYLOAD_BYTES) {
      overflowed = true;
      raw = '';
    }
  });
  process.stdin.on('end', () => {
    clearTimeout(timer);
    if (overflowed) {
      failClosed(`hook payload exceeded ${MAX_PAYLOAD_BYTES} bytes`);
      return;
    }

    let payload;
    try {
      payload = JSON.parse(raw);
    } catch (err) {
      failClosed(`hook payload was not valid JSON: ${String(err)}`);
      return;
    }

    if (payload && typeof payload === 'object') {
      if (typeof payload.tool_name === 'string') context.tool = payload.tool_name;
      if (typeof payload.session_id === 'string') context.sessionId = payload.session_id;
      if (payload.tool_input && typeof payload.tool_input === 'object') {
        // Only the path-shaped fields, so the audit line cannot become a dump
        // of file contents or a huge todo list.
        const summary = {};
        for (const { key, value } of collectPathCandidates(payload.tool_input)) {
          summary[key] = value.length > 300 ? `${value.slice(0, 300)}…` : value;
        }
        for (const key of GLOB_KEYS) {
          const v = payload.tool_input[key];
          if (typeof v === 'string') summary[key] = v.length > 300 ? `${v.slice(0, 300)}…` : v;
        }
        if (Object.keys(summary).length > 0) context.input = summary;
      }
    }

    try {
      emit(decide(payload, config), context);
    } catch (err) {
      failClosed(`guard failed while evaluating the call: ${String(err)}`);
    }
  });
}

// Only run the protocol when executed as a program. Importing this file (the
// tests do) must have no side effects.
const invokedDirectly =
  process.argv[1] !== undefined &&
  (() => {
    try {
      return fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname);
    } catch {
      return false;
    }
  })();

if (invokedDirectly) main();
