import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Stack detection from marker files.
 *
 * Marker-file based on purpose: it is one `readdir` the scanner already did,
 * it never reads source, and it is stable. The only files actually *opened* are
 * small manifests (`package.json`, `pubspec.yaml`, ...), each capped in size.
 */

/** Files whose presence means "this directory is a project", mapped to a stack label. */
const MARKERS: ReadonlyArray<readonly [string, string]> = [
  ['package.json', 'node'],
  ['deno.json', 'deno'],
  ['deno.jsonc', 'deno'],
  ['bun.lockb', 'bun'],
  ['tsconfig.json', 'typescript'],
  ['pubspec.yaml', 'flutter/dart'],
  ['Cargo.toml', 'rust'],
  ['go.mod', 'go'],
  ['requirements.txt', 'python'],
  ['pyproject.toml', 'python'],
  ['setup.py', 'python'],
  ['Pipfile', 'python'],
  ['environment.yml', 'python/conda'],
  ['pom.xml', 'java/maven'],
  ['build.gradle', 'jvm/gradle'],
  ['build.gradle.kts', 'jvm/gradle'],
  ['settings.gradle', 'jvm/gradle'],
  ['Gemfile', 'ruby'],
  ['composer.json', 'php'],
  ['mix.exs', 'elixir'],
  ['CMakeLists.txt', 'cmake'],
  ['Makefile', 'make'],
  ['Dockerfile', 'docker'],
  ['docker-compose.yml', 'docker'],
  ['CMakePresets.json', 'cmake'],
  ['*.sln', 'dotnet'],
];

/** Anything here also marks a project, but says nothing about the stack. */
const WEAK_MARKERS = ['.git', 'README.md', 'README', 'README.txt', 'readme.md', '.gitignore', 'index.html'];

/** package.json dependencies worth one word in the digest. */
const DEP_LABELS: ReadonlyArray<readonly [string, string]> = [
  ['next', 'next.js'],
  ['react-native', 'react-native'],
  ['react', 'react'],
  ['vue', 'vue'],
  ['svelte', 'svelte'],
  ['@angular/core', 'angular'],
  ['express', 'express'],
  ['fastify', 'fastify'],
  ['hono', 'hono'],
  ['electron', 'electron'],
  ['vite', 'vite'],
  ['vitest', 'vitest'],
  ['jest', 'jest'],
  ['prisma', 'prisma'],
  ['mongoose', 'mongodb'],
  ['tailwindcss', 'tailwind'],
];

const MAX_MANIFEST_BYTES = 256 * 1024;

export interface StackFacts {
  stack: string[];
  /** Best available one-line description. */
  summary?: string;
  /** Preferred display name when the manifest disagrees with the directory name. */
  name?: string;
}

/** Does this listing look like a project directory at all? */
export function looksLikeProject(entries: readonly string[]): boolean {
  const set = new Set(entries);
  if (MARKERS.some(([file]) => !file.includes('*') && set.has(file))) return true;
  if (WEAK_MARKERS.some((file) => set.has(file))) return true;
  return entries.some((e) => e.endsWith('.sln') || e.endsWith('.csproj') || e.endsWith('.xcodeproj'));
}

async function readSmall(file: string): Promise<string | undefined> {
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > MAX_MANIFEST_BYTES) return undefined;
    return await fs.readFile(file, 'utf8');
  } catch {
    return undefined;
  }
}

/**
 * Detect stack labels for `dir` given its top-level `entries`.
 * Never throws: an unreadable manifest simply contributes nothing.
 */
export async function detectStack(dir: string, entries: readonly string[]): Promise<StackFacts> {
  const set = new Set(entries);
  const stack = new Set<string>();
  const facts: StackFacts = { stack: [] };

  for (const [file, label] of MARKERS) {
    if (file.includes('*')) {
      const ext = file.slice(1);
      if (entries.some((e) => e.endsWith(ext))) stack.add(label);
      continue;
    }
    if (set.has(file)) stack.add(label);
  }
  if (entries.some((e) => e.endsWith('.csproj'))) stack.add('dotnet');
  if (entries.some((e) => e.endsWith('.xcodeproj'))) stack.add('xcode');

  if (set.has('package.json')) {
    const text = await readSmall(path.join(dir, 'package.json'));
    if (text) {
      try {
        const pkg = JSON.parse(text) as Record<string, unknown>;
        if (typeof pkg['name'] === 'string' && pkg['name'].trim() !== '') facts.name = pkg['name'].trim();
        if (typeof pkg['description'] === 'string' && pkg['description'].trim() !== '') {
          facts.summary = pkg['description'].trim();
        }
        const deps: Record<string, unknown> = {
          ...(typeof pkg['dependencies'] === 'object' && pkg['dependencies'] !== null
            ? (pkg['dependencies'] as Record<string, unknown>)
            : {}),
          ...(typeof pkg['devDependencies'] === 'object' && pkg['devDependencies'] !== null
            ? (pkg['devDependencies'] as Record<string, unknown>)
            : {}),
        };
        for (const [dep, label] of DEP_LABELS) {
          if (Object.prototype.hasOwnProperty.call(deps, dep)) stack.add(label);
        }
        if (typeof pkg['type'] === 'string' && pkg['type'] === 'module') stack.add('esm');
      } catch {
        // A malformed package.json is the project's problem, not the daemon's.
      }
    }
  }

  if (set.has('pubspec.yaml')) {
    const text = await readSmall(path.join(dir, 'pubspec.yaml'));
    if (text) {
      const desc = /^description:\s*(.+)$/m.exec(text);
      if (desc?.[1]) facts.summary ??= desc[1].trim().replace(/^["']|["']$/g, '');
      if (/^\s*flutter:/m.test(text)) stack.add('flutter');
    }
  }

  if (set.has('Cargo.toml')) {
    const text = await readSmall(path.join(dir, 'Cargo.toml'));
    if (text) {
      const desc = /^description\s*=\s*"([^"]*)"/m.exec(text);
      if (desc?.[1]) facts.summary ??= desc[1].trim();
    }
  }

  // 'typescript' alone is noise next to 'node'; keep both only when meaningful.
  if (stack.has('typescript') && stack.has('node')) stack.delete('esm');

  facts.stack = [...stack].sort();
  return facts;
}
