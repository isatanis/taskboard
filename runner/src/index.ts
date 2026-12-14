import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { parseRunnerConfig } from './config.js';
import { createRunner } from './runner.js';
import { NodeAgentSpawner } from './spawner.js';
import { HttpMcpClient } from './taskboardClient.js';

/**
 * Runner entrypoint. Usage:
 *
 *   npm run runner            # poll forever (Ctrl-C stops after the current cycle)
 *   npm run runner -- --once  # one poll cycle, then exit
 *
 * Configuration is environment-only (`RUNNER_*`, see `config.ts`); the
 * token is read here and handed to the MCP client — never logged and
 * stripped from agent child environments by the runner core.
 */

export async function main(
  argv: string[] = process.argv.slice(2),
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  const unknown = argv.filter((a) => a !== '--once');
  if (unknown.length > 0) {
    throw new Error(`Unknown argument(s): ${unknown.join(' ')}. Usage: runner [--once]`);
  }

  const config = parseRunnerConfig(env);
  const client = new HttpMcpClient({ baseUrl: config.baseUrl, token: config.apiToken });
  const runner = createRunner({
    client,
    spawner: new NodeAgentSpawner(),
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
    if (argv.includes('--once')) {
      const summary = await runner.pollOnce();
      console.log(`[runner] one poll cycle: ${JSON.stringify(summary)}`);
    } else {
      console.log(
        `[runner] polling ${config.baseUrl}/mcp every ${config.pollIntervalMs} ms (maxConcurrent=${config.maxConcurrent}, timeout=${config.runTimeoutMs} ms)`,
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
