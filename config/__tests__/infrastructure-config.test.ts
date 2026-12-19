// @vitest-environment node
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Read a UTF-8 file from the project root.
 *
 * Args:
 *   segments: Path segments relative to the project root.
 * Returns:
 *   The file contents.
 */
async function readProjectFile(...segments: string[]): Promise<string> {
  return fs.readFile(path.join(process.cwd(), ...segments), 'utf-8');
}

/**
 * Extract an indented YAML mapping block starting at `indent + name:`.
 *
 * Args:
 *   content: Full YAML document text.
 *   name: Mapping key to locate.
 *   indent: Leading spaces of the key.
 *
 * Returns:
 *   The key line and its more-indented children, or an empty string when the
 *   key is absent.
 */
function mappingBlock(content: string, name: string, indent: number): string {
  const prefix = ' '.repeat(indent);
  const lines = content.split('\n');
  const start = lines.findIndex((line) => line === `${prefix}${name}:`);
  if (start < 0) return '';

  const collected = [lines[start]];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === '') {
      collected.push(line);
      continue;
    }
    const leading = line.match(/^ */)?.[0].length ?? 0;
    if (leading <= indent) break;
    collected.push(line);
  }
  return collected.join('\n');
}

/**
 * Extract one Docker build stage from a Dockerfile.
 *
 * Args:
 *   dockerfile: Full Dockerfile text.
 *   stageName: Name from the `FROM ... AS <stageName>` line.
 *
 * Returns:
 *   The lines of that stage, or an empty string when the stage is absent.
 */
function dockerStage(dockerfile: string, stageName: string): string {
  const lines = dockerfile.split('\n');
  const start = lines.findIndex((line) => new RegExp(`^FROM .* AS ${stageName}\\s*$`).test(line));
  if (start < 0) return '';
  const rest = lines.slice(start + 1);
  const next = rest.findIndex((line) => line.startsWith('FROM '));
  return [lines[start], ...(next < 0 ? rest : rest.slice(0, next))].join('\n');
}

describe('container and compose configuration', () => {
  it('lets Next.js middleware receive request bodies up to the Nginx limit', async () => {
    const nginx = await readProjectFile('config', 'nginx', 'default.conf');
    const nginxLimit = nginx.match(/\bclient_max_body_size\s+(\d+)M;/)?.[1];
    expect(nginxLimit).toBeDefined();

    const require = createRequire(import.meta.url);
    const nextConfig = require('../../next.config.js');
    expect(nextConfig.experimental?.proxyClientMaxBodySize).toBe(`${nginxLimit}mb`);
  });

  it('mounts persistent libreTranslate models in both compose stacks', async () => {
    for (const composeFile of ['docker-compose.production.yml', 'docker-compose.yml']) {
      const compose = await readProjectFile(composeFile);
      const service = mappingBlock(compose, 'libretranslate', 2);

      expect(service).toContain('libretranslate-models:/home/libretranslate/.local');
      expect(compose).toMatch(/^ {2}libretranslate-models:$/m);
    }
  });

  it('keeps dev compose tied to the local stack without overriding .env', async () => {
    const compose = await readProjectFile('docker-compose.yml');
    const webmail = mappingBlock(compose, 'webmail', 2);

    expect(webmail).toMatch(/depends_on:[\s\S]*- stalwart/);
    expect(webmail).not.toMatch(/^\s+environment:/m);
    expect(compose).not.toContain('localhost');
    expect(compose).not.toContain('1443:443');
  });

  it('uses loopback health probes in production compose', async () => {
    const compose = await readProjectFile('docker-compose.production.yml');

    expect(compose).not.toContain('localhost');
    expect(mappingBlock(compose, 'nginx', 2)).toContain('http://127.0.0.1/api/health');
  });

  it('builds and runs better-sqlite3 in the same libc environment without copying C sources', async () => {
    const dockerfile = await readProjectFile('Dockerfile');
    const base = dockerStage(dockerfile, 'base');
    const runner = dockerStage(dockerfile, 'runner');

    expect(base).toMatch(/apk add --no-cache[^\n]*\blibc6-compat\b/);
    expect(runner).toMatch(/apk add --no-cache[^\n]*\blibc6-compat\b/);
    expect(runner).toContain('/app/node_modules/better-sqlite3/package.json');
    expect(runner).toContain('/app/node_modules/better-sqlite3/lib');
    expect(runner).toContain('/app/node_modules/better-sqlite3/prebuilds');
    expect(runner).not.toMatch(
      /COPY[^\n]*\/app\/node_modules\/better-sqlite3\s+\.\/node_modules\/better-sqlite3/
    );
    expect(runner).not.toMatch(/COPY[^\n]*\/app\/node_modules\/better-sqlite3\/(src|deps|build)/);
  });

  it('excludes built scripts from TypeScript checking', async () => {
    const tsconfig = JSON.parse(await readProjectFile('tsconfig.json')) as {
      exclude?: string[];
    };

    expect(tsconfig.exclude).toContain('dist');
  });

  it('pins sharp to the version Next.js expects and drops the unused eslintrc direct dependency', async () => {
    const pkg = JSON.parse(await readProjectFile('package.json')) as {
      devDependencies?: Record<string, string>;
      overrides?: Record<string, string>;
    };
    const lock = JSON.parse(await readProjectFile('package-lock.json')) as {
      packages: Record<string, { version?: string; devDependencies?: Record<string, string> }>;
    };

    expect(pkg.devDependencies).not.toHaveProperty('@eslint/eslintrc');
    expect(lock.packages['']?.devDependencies).not.toHaveProperty('@eslint/eslintrc');
    expect(pkg.overrides?.sharp).toBe('^0.35.6');
    expect(lock.packages['node_modules/sharp']?.version).toBe('0.35.6');
  });

  it('runs lint, audit and a runtime smoke test in the image workflow', async () => {
    const workflow = await readProjectFile('.github/workflows/docker-build.yml');
    const testJob = mappingBlock(workflow, 'test', 2);
    const smokeJob = mappingBlock(workflow, 'smoke', 2);
    const publishJob = mappingBlock(workflow, 'publish', 2);

    expect(workflow).toMatch(/^concurrency:/m);
    expect(testJob).toContain('npm run lint');
    expect(testJob).toContain('npm audit --audit-level=high');
    expect(smokeJob).toContain('server.js');
    expect(smokeJob).toContain('better-sqlite3');
    expect(smokeJob).toContain('dist/scripts/backup.js');
    expect(publishJob).toEqual(expect.stringContaining('smoke'));
    expect(workflow).not.toMatch(/type=raw,value=latest/);
    expect(workflow).toContain('type=semver,pattern={{version}}');
  });

  it('uses a non-zero audit threshold in the main CI workflow', async () => {
    const workflow = await readProjectFile('.github/workflows/ci.yml');

    expect(workflow).toContain('npm audit --audit-level=high');
  });
});
