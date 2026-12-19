// @vitest-environment node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const DEPLOY_SCRIPT = path.join(process.cwd(), 'deploy.sh');

interface DeployFixtureOptions {
  environment: 'production' | 'dev';
  envFiles: string[];
  dataOwner?: string;
  nestedDataOwner?: string;
  existingStalwart?: boolean;
}

interface DeployFixture {
  dir: string;
  logPath: string;
  env: NodeJS.ProcessEnv;
}

const fixtures: string[] = [];

/**
 * Build a temporary project directory with a fake Docker CLI and fake stat.
 *
 * Args:
 *   options: Environment files to create and the behavior simulated by the
 *     fake commands.
 *
 * Returns:
 *   Paths and environment needed to run the copied deploy script.
 */
async function createFixture(options: DeployFixtureOptions): Promise<DeployFixture> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'homemail-deploy-'));
  fixtures.push(dir);
  const binDir = path.join(dir, 'bin');
  const logPath = path.join(dir, 'docker.log');
  await fs.mkdir(binDir);
  await fs.copyFile(DEPLOY_SCRIPT, path.join(dir, 'deploy.sh'));
  await fs.chmod(path.join(dir, 'deploy.sh'), 0o755);
  await fs.mkdir(path.join(dir, 'data'));
  await fs.writeFile(path.join(dir, 'data', 'nested.db'), '');
  await fs.writeFile(logPath, '');

  if (options.environment === 'production') {
    await fs.writeFile(path.join(dir, 'docker-compose.production.yml'), 'services: {}\n');
  } else {
    await fs.writeFile(path.join(dir, 'docker-compose.yml'), 'services: {}\n');
  }
  for (const file of options.envFiles) {
    await fs.writeFile(path.join(dir, file), '');
  }

  const dockerScript = `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
case "$*" in
  "compose version")
    exit 0
    ;;
  *" config")
    printf 'volumes:\\n  stalwart-data:\\n    name: homemail_stalwart-data\\n'
    exit 0
    ;;
  "volume ls --format {{.Name}}")
    printf '%s\\n' "homemail_stalwart-data"
    exit 0
    ;;
esac
if [ "$1" = "run" ]; then
  exit 0
fi
if [ "$1" = "compose" ]; then
  case "$*" in
    *" ps -a -q stalwart")
      if [ "\${FAKE_EXISTING_STALWART:-1}" = "1" ]; then
        printf '%s\\n' "stalwart-container"
      fi
      exit 0
      ;;
  esac
fi
exit 0
`;
  const nestedDataOwner = options.nestedDataOwner ?? options.dataOwner ?? '1001:1001';
  const statScript = `#!/bin/sh
case "$3" in
  */data/nested.db) printf '%s\\n' "\${FAKE_NESTED_DATA_OWNER:-${nestedDataOwner}}" ;;
  *) printf '%s\\n' "\${FAKE_DATA_OWNER:-1001:1001}" ;;
esac
`;
  await fs.writeFile(path.join(binDir, 'docker'), dockerScript);
  await fs.writeFile(path.join(binDir, 'stat'), statScript);
  await fs.chmod(path.join(binDir, 'docker'), 0o755);
  await fs.chmod(path.join(binDir, 'stat'), 0o755);

  return {
    dir,
    logPath,
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      FAKE_DOCKER_LOG: logPath,
      FAKE_DATA_OWNER: options.dataOwner ?? '1001:1001',
      FAKE_NESTED_DATA_OWNER: nestedDataOwner,
      FAKE_EXISTING_STALWART: options.existingStalwart === false ? '0' : '1',
    },
  };
}

/**
 * Run the copied deploy script inside its fixture.
 *
 * Args:
 *   fixture: Temporary project built by createFixture.
 *   environment: Argument passed to deploy.sh.
 *
 * Returns:
 *   Exit status, combined output and recorded Docker invocations.
 */
async function runDeploy(
  fixture: DeployFixture,
  environment: 'production' | 'dev'
): Promise<{ status: number | null; output: string; calls: string[] }> {
  const result = spawnSync('bash', ['deploy.sh', environment], {
    cwd: fixture.dir,
    input: 'y\n',
    encoding: 'utf-8',
    env: fixture.env,
  });
  const log = await fs.readFile(fixture.logPath, 'utf-8');
  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
    calls: log.split('\n').filter(Boolean),
  };
}

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('deploy.sh', () => {
  it('updates webmail and libretranslate on an existing production stack without stopping Stalwart', async () => {
    const fixture = await createFixture({
      environment: 'production',
      envFiles: ['.env.production'],
    });

    const { status, calls } = await runDeploy(fixture, 'production');

    expect(status).toBe(0);
    expect(calls).toContain(
      'compose -f docker-compose.production.yml pull webmail libretranslate'
    );
    expect(calls).toContain(
      'compose -f docker-compose.production.yml up -d --no-deps webmail libretranslate'
    );
    expect(calls).toContain('compose -f docker-compose.production.yml restart nginx');
    expect(calls.some((call) => call.includes('--remove-orphans'))).toBe(false);
    expect(calls.some((call) => /(^|\s)(down|stop|kill|rm)(\s|$)/.test(call))).toBe(false);
    expect(calls.some((call) => /\bup\b.*\bstalwart\b/.test(call))).toBe(false);
  });

  it('refuses to start when ./data is not owned by 1001:1001', async () => {
    const fixture = await createFixture({
      environment: 'production',
      envFiles: ['.env.production'],
      dataOwner: '0:0',
    });

    const { status, output, calls } = await runDeploy(fixture, 'production');

    expect(status).not.toBe(0);
    expect(output).toContain('1001:1001');
    expect(output).toContain('chown -R 1001:1001 data');
    expect(calls.some((call) => /\b(pull|up|build)\b/.test(call))).toBe(false);
  });

  it('refuses to start when a file inside ./data is not owned by 1001:1001', async () => {
    const fixture = await createFixture({
      environment: 'production',
      envFiles: ['.env.production'],
      nestedDataOwner: '0:0',
    });

    const { status, output, calls } = await runDeploy(fixture, 'production');

    expect(status).not.toBe(0);
    expect(output).toContain('1001:1001');
    expect(output).toContain('chown -R 1001:1001 data');
    expect(calls.some((call) => /\b(pull|up|build)\b/.test(call))).toBe(false);
  });

  it('reports a missing dev .env without requiring .env.example', async () => {
    const fixture = await createFixture({
      environment: 'dev',
      envFiles: [],
    });

    const { status, output, calls } = await runDeploy(fixture, 'dev');

    expect(status).not.toBe(0);
    expect(output).toContain('.env');
    expect(output).not.toContain('.env.example');
    expect(calls.some((call) => /\b(build|up)\b/.test(call))).toBe(false);
  });

  it('checks .env instead of .env.production in dev mode', async () => {
    const fixture = await createFixture({
      environment: 'dev',
      envFiles: ['.env'],
    });

    const { status, output, calls } = await runDeploy(fixture, 'dev');

    expect(status).toBe(0);
    expect(output).not.toContain('.env.production');
    expect(calls).toContain('compose -f docker-compose.yml build --no-cache webmail');
    expect(calls).toContain('compose -f docker-compose.yml up -d --no-deps webmail libretranslate');
    expect(calls).toContain('compose -f docker-compose.yml restart nginx');
  });

  it('does not accept .env.production as the dev configuration', async () => {
    const fixture = await createFixture({
      environment: 'dev',
      envFiles: ['.env.production'],
    });

    const { status, calls } = await runDeploy(fixture, 'dev');

    expect(status).not.toBe(0);
    expect(calls.some((call) => /\b(build|up)\b/.test(call))).toBe(false);
  });
});
