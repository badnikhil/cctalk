import type { AgentRunner } from '../agent/AgentRunner.js';
import { agentRunnerRegistry, registerBuiltinRunners, type AgentRunnerRegistry } from '../agent/registry.js';
import type { Channel } from '../channels/Channel.js';
import { channelRegistry, registerBuiltinChannels, type ChannelRegistry } from '../channels/index.js';
import { registerBuiltinCommands } from '../commands/builtin/index.js';
import type { AgentInfo, CommandHost, CommandRegistry, RunSummary } from '../commands/types.js';
import { RuntimeAllowlist } from '../config/allowlist.js';
import { loadConfig } from '../config/load.js';
import { enabledChannels, inQuietHours, unionRoots } from '../config/resolve.js';
import type { Config } from '../config/schema.js';
import { ProjectIndexer } from '../projectindex/ProjectIndexer.js';
import type { ProjectEntry, ProjectIndexService } from '../projectindex/types.js';
import { realScheduler, type RandomFn, type Scheduler, type SleepFn } from '../safety/delay.js';
import { Pacer } from '../safety/pacer.js';
import { DEFAULT_NUDGE_AFTER_MS } from '../safety/nudge.js';
import { DEFAULT_TYPING_REFRESH_MS } from '../safety/typing.js';
import { createJsonFileStore } from '../store/jsonFile.js';
import type { Store } from '../store/Store.js';
import { createLogger, type Logger } from '../util/logger.js';
import { cctalkHome } from '../util/paths.js';
import { Semaphore } from '../util/queue.js';
import { JsonDeferredQueue, type DeferredQueue } from './deferred.js';
import { primeGlobalSession, warnGlobalSessionScope } from './globalSession.js';
import { buildPipeline } from './middleware/index.js';
import { assertPreflight, type PreflightOptions, type PreflightReport } from './preflight.js';
import { Router } from './Router.js';
import { RunRegistry } from './runs.js';
import { GLOBAL_SESSION_KEY } from './session.js';
import type { CoreServices } from './types.js';

/**
 * The composition root.
 *
 * Everything is constructed here and nowhere else: no module reaches for a
 * singleton logger, a global store or a hardcoded channel. That is what lets the
 * console harness build the *same* daemon with one channel swapped, and what
 * lets tests build it with a fake runner and no filesystem.
 *
 * Startup order is deliberate and each step fails loudly (ADR-008):
 *   registries → config (validated against those registries) → preflight
 *   → store → runner → index → commands → pipeline → router → channels.
 *
 * A channel or runner that another agent has not landed yet simply is not in the
 * registry, and `loadConfig` turns that into a clear "no channel named X is
 * registered (registered: ...)" at boot instead of a mystery at message time.
 */

export interface CreateAppOptions {
  configPath?: string;
  cwd?: string;
  channelRegistry?: ChannelRegistry;
  runnerRegistry?: AgentRunnerRegistry;
  commands?: CommandRegistry;
  logger?: Logger;
  store?: Store;
  /** Pre-built runner, bypassing the registry (tests). */
  runner?: AgentRunner;
  index?: ProjectIndexService;
  deferred?: DeferredQueue;
  /** Channels built outside the registry, e.g. the console harness (tests). */
  extraChannels?: Channel[];

  sleep?: SleepFn;
  random?: RandomFn;
  scheduler?: Scheduler;
  now?: () => number;

  /** Last chance to adjust the loaded config (the console harness uses it). */
  configure?: (config: Config) => void;
  /** `false` skips preflight entirely; an object passes options through. */
  preflight?: boolean | PreflightOptions;

  nudgeAfterMs?: number;
  typingRefreshMs?: number;
  maxQueueDepth?: number;
  indexTtlMs?: number;
  /** How often to check whether quiet hours have ended. Default 60 s. */
  quietHoursTickMs?: number;
  /** Warm the project index in the background at startup. Default true. */
  warmIndex?: boolean;
}

export interface App {
  readonly config: Config;
  readonly configPath: string;
  readonly logger: Logger;
  readonly store: Store;
  readonly router: Router;
  readonly index: ProjectIndexService;
  readonly commands: CommandRegistry;
  readonly runner: AgentRunner;
  readonly channels: Channel[];
  readonly services: CoreServices;
  readonly preflight: PreflightReport | undefined;
  readonly startedAt: number;
  start(): Promise<void>;
  stop(opts?: { timeoutMs?: number }): Promise<void>;
}

/**
 * Union of every enabled contact's roots — what the indexer covers.
 *
 * The same union is the *effective* root set of a global session (ADR-030),
 * which is why it lives in `config/resolve.ts` now and this is a thin alias.
 */
export function indexRoots(config: Config): string[] {
  return unionRoots(config);
}

export async function createApp(opts: CreateAppOptions = {}): Promise<App> {
  const logger = opts.logger ?? createLogger();
  const now = opts.now ?? ((): number => Date.now());
  const scheduler = opts.scheduler ?? realScheduler;

  // 1. Registries first: the config is validated *against* them.
  const channels = opts.channelRegistry ?? registerBuiltinChannels(channelRegistry);
  const runners = opts.runnerRegistry ?? registerBuiltinRunners(agentRunnerRegistry);

  // 2. Config.
  const { config, sourcePath } = await loadConfig({
    ...(opts.configPath !== undefined ? { path: opts.configPath } : {}),
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
    knownChannels: channels.names(),
    knownRunners: runners.names(),
  });
  opts.configure?.(config);

  // 2b. The runtime allowlist overlay (`/allow`). Constructed before it is
  // loaded, so it can snapshot which ids came from the config file — that
  // snapshot is what makes "the config file always wins" decidable later
  // (ADR-033). Merged here, before preflight and before the indexer computes
  // its roots, so a restored contact is indistinguishable from a configured one
  // for the rest of startup.
  const allowlist = new RuntimeAllowlist({ config, logger });
  await allowlist.load();

  // 3. Preflight: does the world the config points at actually exist?
  let preflightReport: PreflightReport | undefined;
  if (opts.preflight !== false) {
    preflightReport = await assertPreflight(
      config,
      logger,
      typeof opts.preflight === 'object' ? opts.preflight : {},
    );
  }

  // 4. Store.
  const store = opts.store ?? createJsonFileStore({ logger });
  await store.init();

  // 5. Runner.
  const runner = opts.runner ?? runners.create(config.agent.runner, config.agent, { logger });

  // 6. Project index.
  const index =
    opts.index ??
    new ProjectIndexer({
      roots: indexRoots(config),
      logger: logger.child({ mod: 'projectindex' }),
      now,
      ...(opts.indexTtlMs !== undefined ? { ttlMs: opts.indexTtlMs } : {}),
    });

  // 7. Commands.
  const commands = opts.commands ?? registerBuiltinCommands();

  // 8. Services shared by every message.
  const startedAt = now();
  const runs = new RunRegistry(now);
  const pacer = new Pacer({
    safety: config.safety,
    ...(opts.sleep ? { sleep: opts.sleep } : {}),
    ...(opts.random ? { random: opts.random } : {}),
  });
  const deferred = opts.deferred ?? new JsonDeferredQueue({ logger, now });
  await deferred.load();

  const host: CommandHost = {
    uptimeMs: () => now() - startedAt,
    abortRun: (key, reason) => runs.abort(key, reason),
    activeRuns: (): RunSummary[] => runs.list(),
    projects: (roots) => index.projectsFor(roots),
    reindex: async (roots): Promise<ProjectEntry[]> => {
      await index.refresh();
      return await index.projectsFor(roots);
    },
    indexAgeMs: () => index.ageMs(),
    agentInfo: (): AgentInfo => ({
      runner: config.agent.runner,
      model: config.agent.model,
      policy: config.defaults.policy,
      maxConcurrent: config.agent.maxConcurrent,
      timeoutMs: config.agent.timeoutMs,
    }),
    allowlist,
  };

  const services: CoreServices = {
    commands,
    runner,
    index,
    runs,
    pacer,
    host,
    deferred,
    semaphore: new Semaphore(config.agent.maxConcurrent),
    scheduler,
    nudgeAfterMs: opts.nudgeAfterMs ?? DEFAULT_NUDGE_AFTER_MS,
    typingRefreshMs: opts.typingRefreshMs ?? DEFAULT_TYPING_REFRESH_MS,
  };

  // 9. Pipeline + router.
  const router = new Router({
    config,
    store,
    logger,
    pipeline: buildPipeline(),
    services,
    pacer,
    now,
    ...(opts.maxQueueDepth !== undefined ? { maxQueueDepth: opts.maxQueueDepth } : {}),
  });

  // 10. Channels.
  const built: Channel[] = [...(opts.extraChannels ?? [])];
  for (const name of enabledChannels(config)) {
    const block = config.channels[name];
    if (!block) continue;
    if (built.some((c) => c.name === name)) continue; // already supplied by the caller
    const channel = channels.create(name, block, {
      logger: logger.child({ mod: name }),
      store,
      dataDir: cctalkHome(),
      // Channels need the trigger only to decide whether traffic they would
      // otherwise drop is a request. The gate itself is `middleware/mention.ts`.
      mention: config.mention,
    });
    built.push(channel);
  }
  for (const channel of built) router.attach(channel);

  let quietTicker: NodeJS.Timeout | undefined;
  let stopped = false;

  const app: App = {
    config,
    configPath: sourcePath,
    logger,
    store,
    router,
    index,
    commands,
    runner,
    channels: built,
    services,
    preflight: preflightReport,
    startedAt,

    async start(): Promise<void> {
      logger.info(
        {
          config: sourcePath,
          channels: built.map((c) => c.name),
          runner: runner.name,
          contacts: config.contacts.filter((c) => c.enabled).length,
        },
        'cctalk starting',
      );

      // One shared session: say so, loudly and once, including whose roots the
      // union widened. A future reader must not believe that narrowing one
      // contact's `roots` isolates them while this is on (ADR-030).
      warnGlobalSessionScope(config, logger);

      // Establish the shared session before the channels connect, so the first
      // real message does not pay session-creation latency. Not awaited and
      // never fatal: on any failure the first message creates it lazily, exactly
      // as it always did. It runs in the session's own queue lane, so a message
      // that arrives mid-priming waits rather than minting a second session.
      if (config.session.scope === 'global' && config.session.startAtBoot) {
        void router
          .runInLane(GLOBAL_SESSION_KEY, () =>
            primeGlobalSession({ config, store, runner, logger }),
          )
          .catch((err: unknown) => {
            logger.warn({ err }, 'could not prime the shared session; it will be created lazily');
          });
      }

      for (const channel of built) {
        await channel.start();
      }

      // Any message parked before a restart is answered as soon as we are up
      // (and it is no longer quiet hours).
      if (!inQuietHours(config, new Date(now()))) {
        void router.releaseDeferred().catch((err: unknown) => {
          logger.warn({ err }, 'could not release deferred messages');
        });
      }
      if (config.defaults.quietHours.enabled) {
        const tick = opts.quietHoursTickMs ?? 60_000;
        quietTicker = setInterval(() => {
          if (inQuietHours(config, new Date(now()))) return;
          void router.releaseDeferred().catch(() => undefined);
        }, tick);
        if (typeof quietTicker.unref === 'function') quietTicker.unref();
      }

      // Warm the index off the critical path: the first question should not pay
      // for a full disk walk.
      if (opts.warmIndex !== false) {
        void index
          .get()
          .then((built) => logger.info({ projects: built.projects.length }, 'project index ready'))
          .catch((err: unknown) => logger.warn({ err }, 'project index warm-up failed'));
      }

      logger.info('cctalk ready');
    },

    async stop({ timeoutMs = 15_000 } = {}): Promise<void> {
      if (stopped) return;
      stopped = true;
      logger.info('cctalk stopping — finishing in-flight replies');

      if (quietTicker) clearInterval(quietTicker);
      router.pause();

      const drained = await router.drain(timeoutMs);
      if (!drained) {
        logger.warn('in-flight work did not finish in time; aborting runs');
        router.abortAll('shutdown timeout');
        await router.drain(2000);
      }

      for (const channel of built) {
        try {
          await channel.stop();
        } catch (err) {
          logger.warn({ err, channel: channel.name }, 'channel did not stop cleanly');
        }
      }

      // After the channels, so nothing can arrive and spawn a fresh child once
      // the pool is torn down. PersistentCliRunner holds one `claude` process
      // per active conversation; skipping this orphans them.
      if (runner.dispose) {
        try {
          await runner.dispose();
        } catch (err) {
          logger.warn({ err, runner: runner.name }, 'runner did not dispose cleanly');
        }
      }

      await store.close();
      logger.info('cctalk stopped');
    },
  };

  return app;
}
