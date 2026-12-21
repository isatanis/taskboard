import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { parseRunnerConfig } from './config.js';
import { loadRunnerEnv } from './envFile.js';
import { createManagedRunner } from './managedRunner.js';
import { createRunner } from './runner.js';
import { NodeAgentSpawner } from './spawner.js';
import { HttpMcpClient } from './taskboardClient.js';

/**
 * Runner entrypoint. Usage:
 *
 *   npm run runner            # poll forever (Ctrl-C stops after the current cycle)
 *   npm run runner -- --once  # one poll cycle, then exit
 *   npm run runner -- --env-file runner.grok.env   # read only that file
 *
 * Configuration is `RUNNER_*` from `runner.env` and `runner.env.local`
 * in the working directory (or only the `--env-file` / `RUNNER_ENV_FILE`
 * file), overridden by non-blank process values
 * (see `envFile.ts` and `config.ts`). File values are merged only into
 * the object passed to `parseRunnerConfig` and are not written onto
 * `process.env`, so a token that exists only in `runner.env` is never
 * inherited by a child. A token already in the process environment is
 * still stripped from agent children by the runner core. The token is
 * never logged.
 *
 * `RUNNER_MODE` defaults to `managed` and runs the managed supervisor,
 * which claims queued backlog work and supervises each attempt
 * (isolated worktrees, lease renewal, one structured outcome per run).
 * `legacy` refuses to start. `--once` is a real execution cycle: it
 * fills capacity, drains, and exits; it is never a dry run.
 */

const USAGE = 'Usage: runner [--once] [--env-file <path>]';

export function parseRunnerArgs(argv: string[]): { once: boolean; envFile?: string } {
  let once = false;
  let envFile: string | undefined;
  const unknown: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--once') once = true;
    else if (arg === '--env-file') {
      envFile = argv[++i];
      if (envFile === undefined || envFile.trim() === '') {
        throw new Error(`--env-file needs a path. ${USAGE}`);
      }
    } else if (arg.startsWith('--env-file=')) {
      envFile = arg.slice('--env-file='.length);
      if (envFile.trim() === '') throw new Error(`--env-file needs a path. ${USAGE}`);
    } else unknown.push(arg);
  }
  if (unknown.length > 0) {
    throw new Error(`Unknown argument(s): ${unknown.join(' ')}. ${USAGE}`);
  }
  return { once, ...(envFile !== undefined ? { envFile } : {}) };
}

export async function main(
  argv: string[] = process.argv.slice(2),
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  const args = parseRunnerArgs(argv);

  const config = parseRunnerConfig(
    loadRunnerEnv(env, args.envFile !== undefined ? { envFile: args.envFile } : undefined),
  );
  const mode = config.mode ?? 'managed';
  const client = new HttpMcpClient({ baseUrl: config.baseUrl, token: config.apiToken });
  const spawner = new NodeAgentSpawner();
  const runner =
    mode === 'managed'
      ? createManagedRunner({
          client,
          spawner,
          config,
          agentId: config.managedAgentId,
          projectKey: config.managedProjectKey,
          homeDir: homedir(),
          cwd: process.cwd(),
        })
      : createRunner({
          client,
          spawner,
          config,
          exists: existsSync,
          homeDir: homedir(),
          cwd: process.cwd(),
        });

  let signals = 0;
  const onSignal = (): void => {
    signals++;
    if (signals === 1) {
      // Stop polling after the current cycle; an in-flight agent run is
      // allowed to finish (or hit its own timeout) rather than being
      // killed mid-write by the runner's shutdown path.
      runner.stop();
    } else {
      process.exit(130);
    }
  };
  // `on`, not `once`: the second signal must reach the counter above.
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  try {
    if (args.once) {
      const summary = await runner.pollOnce();
      console.log(`[runner] one ${mode} poll cycle: ${JSON.stringify(summary)}`);
    } else {
      console.log(
        `[runner:${mode}] polling ${config.baseUrl}/mcp every ${config.pollIntervalMs} ms (maxConcurrent=${config.maxConcurrent}, timeout=${config.runTimeoutMs} ms)`,
      );
      await runner.run();
    }
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

const invokedAsScript =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedAsScript) {
  main().catch((err: unknown) => {
    console.error(`[runner] ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
