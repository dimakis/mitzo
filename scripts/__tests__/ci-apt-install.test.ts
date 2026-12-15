import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { afterEach, expect, it } from 'vitest';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((p) => rmSync(p, { recursive: true, force: true })));

// Fake sudo/apt-get/dpkg-query on PATH; apt-get exits with the fixture's code.
function fixture({ update = 0, install = 0 } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ci-apt-install-'));
  roots.push(root);
  const bin = join(root, 'bin');
  const sources = join(root, 'sources.list.d');
  mkdirSync(bin);
  mkdirSync(sources);
  const tool = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  tool('sudo', 'exec env "$@"');
  tool(
    'apt-get',
    `echo "apt-get $*" >> ${JSON.stringify(join(root, 'calls'))}\n` +
      `[[ $1 == update ]] && exit ${update}\nexit ${install}`,
  );
  tool('dpkg-query', "printf 'install ok installed'");
  writeFileSync(join(sources, 'ubuntu.sources'), 'URIs: mirror+file:/etc/apt/apt-mirrors.txt\n');
  writeFileSync(
    join(sources, 'microsoft-prod.list'),
    'deb https://packages.microsoft.com/ubuntu/26.04/prod resolute main\n',
  );
  const run = () =>
    spawnSync('bash', ['scripts/ci-apt-install.sh', 'bubblewrap', 'socat'], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CI_APT_SOURCES_DIR: sources },
    });
  return { root, sources, run };
}

it('installs from Ubuntu sources after setting aside third-party ones', () => {
  const f = fixture();
  const result = f.run();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(existsSync(join(f.sources, 'ubuntu.sources'))).toBe(true);
  expect(existsSync(join(f.sources, 'microsoft-prod.list'))).toBe(false);
  expect(existsSync(join(f.sources, 'microsoft-prod.list.ci-disabled'))).toBe(true);
  expect(readFileSync(join(f.root, 'calls'), 'utf8')).toContain(
    'apt-get install -y --no-install-recommends bubblewrap socat',
  );
});

it('names the failing stage when Ubuntu itself cannot serve the prerequisites', () => {
  const update = fixture({ update: 100 }).run();
  expect(update.status).toBe(1);
  expect(update.stdout).toContain('::error title=linux_apt_index_unavailable::');
  const install = fixture({ install: 100 }).run();
  expect(install.status).toBe(1);
  expect(install.stdout).toContain(
    '::error title=linux_prerequisite_unavailable::apt-get install failed for: bubblewrap socat',
  );
});

it('installs every Linux job prerequisite through the Ubuntu-only installer', () => {
  for (const file of ['ci.yml', 'prepared-request-native.yml']) {
    const text = readFileSync(join('.github/workflows', file), 'utf8');
    load(text);
    expect(text).not.toMatch(/apt-get (update|install)/);
    expect(text).toContain('bash scripts/ci-apt-install.sh');
  }
});
