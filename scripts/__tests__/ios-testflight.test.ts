import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const adapter = join(repo, 'scripts/operator-actions/ios-testflight.sh');
const project = join(repo, 'frontend/ios/App/App.xcodeproj');
const fastfile = join(repo, 'frontend/ios/fastlane/Fastfile');
const ISSUER = '00000000-1111-2222-3333-444444444444';
const KEY_MATERIAL = 'NOT-A-REAL-PRIVATE-KEY-MATERIAL';
// macOS caps PIDs below 100000; Linux defaults to 4194304. Neither reaches this.
const DEAD_PID = 2147483646;

const temps: string[] = [];
function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function executable(path: string, body: string): void {
  writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(path, 0o755);
}

/**
 * Stub fastlane/xcodebuild/npm plus an operator config and a fake API key. The
 * adapter's upload lock lives under this host's own TMPDIR.
 */
function operatorHost(fastlaneBody = 'exit 0') {
  const dir = temp('mitzo-testflight-');
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const log = join(dir, 'fastlane.log');
  executable(
    join(bin, 'fastlane'),
    `printf '%s|apple_id=%s|password=%s|asp=%s|ci=%s|key=%s|version=%s|sha=%s\\n' "$*" "\${APPLE_ID:-}" "\${FASTLANE_PASSWORD:-}" "\${FASTLANE_APPLE_APPLICATION_SPECIFIC_PASSWORD:-}" "\${CI:-}" "\${ASC_KEY_ID:-}" "\${MITZO_IOS_MARKETING_VERSION:-}" "\${MITZO_BUILD_SHA:-}" >> "${log}"\n${fastlaneBody}`,
  );
  executable(
    join(bin, 'xcodebuild'),
    `echo '{"project":{"schemes":["App"],"targets":["App","MitzoWatch"]}}'`,
  );
  executable(join(bin, 'npm'), 'echo "unexpected npm $*" >&2; exit 1');
  const certs = join(dir, 'certs');
  mkdirSync(certs);
  const key = join(certs, 'AuthKey_ABCDE12345.p8');
  writeFileSync(key, KEY_MATERIAL);
  chmodSync(key, 0o600);
  const config = join(dir, 'app-store-connect.env');
  writeFileSync(config, `# operator config\nASC_ISSUER_ID=${ISSUER}\n`);
  const lockDir = join(dir, `mitzo-ios-testflight.${process.getuid?.() ?? 0}.lock`);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    TMPDIR: dir,
    MITZO_ASC_CONFIG: config,
    MITZO_ASC_KEY_DIR: certs,
    MITZO_IOS_MIN_FREE_GB: '0',
    APPLE_ID: 'someone@example.com',
    FASTLANE_PASSWORD: 'apple-id-password',
    FASTLANE_APPLE_APPLICATION_SPECIFIC_PASSWORD: 'app-specific-password',
  };
  delete env.ASC_KEY_ID;
  delete env.ASC_ISSUER_ID;
  delete env.ASC_KEY_PATH;
  delete env.MITZO_IOS_KEEP_BUILD;
  return { dir, log, config, env, lockDir };
}

function gitIn(cwd: string) {
  return (...args: string[]) => {
    const run = spawnSync(
      'git',
      [
        '-c',
        'user.name=test',
        '-c',
        'user.email=test@example.com',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { cwd, encoding: 'utf8' },
    );
    expect(run.status, run.stderr).toBe(0);
    return run.stdout.trim();
  };
}

/** Copy repository files into a temporary root at the same relative paths. */
function copyInto(root: string, files: string[]): void {
  for (const file of files) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    copyFileSync(join(repo, file), join(root, file));
  }
}

const PROJECT_FILES = [
  'frontend/ios/App/App.xcodeproj/project.pbxproj',
  'frontend/ios/App/App.xcodeproj/xcshareddata/xcschemes/App.xcscheme',
  'frontend/ios/fastlane/Fastfile',
];

/**
 * A throwaway checkout of the deploy script and the Xcode project, so the
 * script's build cleanup and source checks never touch the real repository.
 * `base` is an earlier main commit, `head` is main's tip.
 */
function deployRepo() {
  const root = temp('mitzo-testflight-deploy-');
  copyInto(root, ['scripts/deploy-testflight.sh', ...PROJECT_FILES]);
  const git = gitIn(root);
  git('init', '--quiet', '--initial-branch=main');
  git('add', '.');
  git('commit', '--quiet', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  writeFileSync(join(root, 'notes.txt'), 'release');
  git('add', '.');
  git('commit', '--quiet', '-m', 'release');
  const head = git('rev-parse', 'HEAD');
  return { root, git, base, head, script: join(root, 'scripts/deploy-testflight.sh') };
}

function deploy(
  target: ReturnType<typeof deployRepo>,
  host: ReturnType<typeof operatorHost>,
  args: string[],
) {
  return spawnSync('bash', [target.script, ...args], {
    encoding: 'utf8',
    env: { ...host.env, MITZO_IOS_MAIN_REF: 'main' },
  });
}

const UPLOADED_RECEIPT =
  'printf \'{\\n  "kind": "ios-testflight",\\n  "outcome": "uploaded",\\n  "version": "%s",\\n  "buildNumber": "7",\\n  "buildSha": "%s"\\n}\\n\' "$MITZO_IOS_MARKETING_VERSION" "$MITZO_BUILD_SHA" > "$MITZO_TESTFLIGHT_RECEIPT"';

describe('committed Xcode project for fastlane', () => {
  it('shares the App scheme for the App target and an Xcode workspace for the project', () => {
    const scheme = readFileSync(join(project, 'xcshareddata/xcschemes/App.xcscheme'), 'utf8');
    const target = /BlueprintIdentifier = "([0-9A-F]{24})"\s+BuildableName = "App\.app"/.exec(
      scheme,
    )?.[1];
    expect(target).toBeDefined();
    const pbxproj = readFileSync(join(project, 'project.pbxproj'), 'utf8');
    expect(pbxproj).toContain(`${target} /* App */ = {\n\t\t\tisa = PBXNativeTarget;`);
    expect(scheme).toMatch(/<ArchiveAction\s+buildConfiguration = "Release"/);
    expect(
      readFileSync(join(project, 'project.xcworkspace/contents.xcworkspacedata'), 'utf8'),
    ).toContain('location = "self:"');
  });

  it('keeps the iPhone and Watch marketing versions identical and embeds the build SHA', () => {
    const pbxproj = readFileSync(join(project, 'project.pbxproj'), 'utf8');
    const versions = new Set(
      [...pbxproj.matchAll(/MARKETING_VERSION = ([^;]+);/g)].map((m) => m[1]),
    );
    expect([...versions]).toEqual(['1.1.0']);
    const plist = readFileSync(join(repo, 'frontend/ios/App/App/Info.plist'), 'utf8');
    expect(plist).toMatch(/<key>MitzoBuildSHA<\/key>\s*<string>\$\(MITZO_BUILD_SHA\)<\/string>/);
  });

  it('builds the project with API-key auth and never an Apple ID', () => {
    const lanes = readFileSync(fastfile, 'utf8');
    expect(lanes).toContain('PROJECT = "App/App.xcodeproj"');
    expect(lanes).toMatch(/build_app\(\s+project: PROJECT,/);
    expect(lanes).not.toMatch(/workspace:/);
    expect(lanes).toContain('app_store_connect_api_key(');
    expect(lanes).toMatch(/upload_to_testflight\(\s+api_key: api_key,/);
    expect(lanes).toContain('-authenticationKeyPath');
    const appfile = readFileSync(join(repo, 'frontend/ios/fastlane/Appfile'), 'utf8');
    expect(appfile).not.toMatch(/apple_id\(/);
  });
});

describe('deploy-testflight.sh', () => {
  it('checks the API key without Apple-ID credentials or key material in output', () => {
    const host = operatorHost();
    const result = deploy(deployRepo(), host, ['--check']);
    expect(result.status, result.stderr).toBe(0);
    const calls = readFileSync(host.log, 'utf8').trim().split('\n');
    expect(calls).toEqual([
      `api_key_check|apple_id=|password=|asp=|ci=1|key=ABCDE12345|version=|sha=`,
    ]);
    expect(result.stdout).toContain('key ABCDE12345');
    expect(result.stdout + result.stderr).not.toContain(KEY_MATERIAL);
    expect(result.stdout).toContain('nothing was built or uploaded');
  });

  it('names the missing issuer ID and uploads nothing', () => {
    const host = operatorHost();
    writeFileSync(host.config, '');
    const result = deploy(deployRepo(), host, ['--check']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('deploy-testflight[config]: set ASC_ISSUER_ID');
    expect(existsSync(host.log)).toBe(false);
  });

  it('rejects unknown config keys instead of sourcing the file', () => {
    const host = operatorHost();
    writeFileSync(host.config, `ASC_ISSUER_ID=${ISSUER}\nFASTLANE_PASSWORD=nope\n`);
    const result = deploy(deployRepo(), host, ['--check']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("unsupported key 'FASTLANE_PASSWORD'");
  });

  it('uploads with the commit SHA and version and returns the fastlane receipt', () => {
    const host = operatorHost(UPLOADED_RECEIPT);
    const target = deployRepo();
    const receipt = join(host.dir, 'receipt.json');
    const result = deploy(target, host, ['--skip-build', '--receipt', receipt]);
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(host.log, 'utf8').trim()).toBe(
      `beta|apple_id=|password=|asp=|ci=1|key=ABCDE12345|version=1.1.0|sha=${target.head}`,
    );
    expect(JSON.parse(readFileSync(receipt, 'utf8'))).toMatchObject({
      outcome: 'uploaded',
      version: '1.1.0',
      buildNumber: '7',
      buildSha: target.head,
    });
  });

  it('records the failed stage when fastlane fails', () => {
    const host = operatorHost('exit 3');
    const target = deployRepo();
    const receipt = join(host.dir, 'receipt.json');
    const result = deploy(target, host, ['--skip-build', '--receipt', receipt]);
    expect(result.status).toBe(1);
    expect(JSON.parse(readFileSync(receipt, 'utf8'))).toMatchObject({
      kind: 'ios-testflight',
      outcome: 'failed',
      stage: 'archive-upload',
      buildSha: target.head,
    });
  });

  it('removes only the archive products of an upload it ran', () => {
    const build = (target: ReturnType<typeof deployRepo>) =>
      join(target.root, 'frontend/ios/build');
    const products = ['DerivedData/kept', 'Mitzo.xcarchive/kept'];

    const checked = deployRepo();
    for (const product of products) mkdirSync(join(build(checked), product), { recursive: true });
    expect(deploy(checked, operatorHost(), ['--check']).status).toBe(0);
    for (const product of products) expect(existsSync(join(build(checked), product))).toBe(true);

    const uploaded = deployRepo();
    const host = operatorHost(
      `mkdir -p build/DerivedData/new build/Mitzo.xcarchive/new\n${UPLOADED_RECEIPT}`,
    );
    const result = deploy(uploaded, host, ['--skip-build', '--receipt', join(host.dir, 'r.json')]);
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(build(uploaded), 'DerivedData'))).toBe(false);
    expect(existsSync(join(build(uploaded), 'Mitzo.xcarchive'))).toBe(false);
  });

  it('refuses a requested commit that is an earlier main commit than HEAD', () => {
    const host = operatorHost();
    const target = deployRepo();
    const result = deploy(target, host, ['--commit', target.base]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `deploy-testflight[source]: HEAD is ${target.head}, not the requested ${target.base}`,
    );
    expect(existsSync(host.log)).toBe(false);
  });

  it('refuses a requested commit whose tracked files were changed', () => {
    const host = operatorHost();
    const target = deployRepo();
    writeFileSync(join(target.root, 'notes.txt'), 'edited after the commit');
    const result = deploy(target, host, ['--commit', target.head]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('tracked files differ from');
    expect(existsSync(host.log)).toBe(false);
  });

  it('refuses a requested commit that is not on main', () => {
    const host = operatorHost();
    const target = deployRepo();
    target.git('checkout', '--quiet', '-b', 'feature');
    writeFileSync(join(target.root, 'notes.txt'), 'feature');
    target.git('commit', '--quiet', '-am', 'feature');
    const feature = target.git('rev-parse', 'HEAD');
    const result = deploy(target, host, ['--commit', feature]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${feature} is not on main`);
    expect(existsSync(host.log)).toBe(false);
  });

  it('refuses a requested commit that names no commit object', () => {
    const host = operatorHost();
    const result = deploy(deployRepo(), host, ['--commit', 'HEAD^{tree}']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('deploy-testflight[source]: unknown commit');
  });

  it('refuses to pair a requested commit with previously synced web assets', () => {
    const host = operatorHost();
    const target = deployRepo();
    const result = deploy(target, host, ['--skip-build', '--commit', target.head]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('--skip-build cannot be combined with --commit');
    expect(existsSync(host.log)).toBe(false);
  });
});

describe('operator-action adapter: ios-testflight', () => {
  function sourceRepo() {
    const root = temp('mitzo-testflight-source-');
    const git = gitIn(root);
    git('init', '--quiet', '--initial-branch=main');
    copyInto(root, PROJECT_FILES);
    writeFileSync(join(root, 'package-lock.json'), '{}\n');
    git('add', '.');
    git('commit', '--quiet', '-m', 'feat(ios): release candidate');
    const onMain = git('rev-parse', 'HEAD');
    git('checkout', '--quiet', '-b', 'feature');
    writeFileSync(join(root, 'extra.txt'), 'x');
    git('add', '.');
    git('commit', '--quiet', '-m', 'wip');
    const offMain = git('rev-parse', 'HEAD');
    git('checkout', '--quiet', 'main');
    return { root, git, onMain, offMain };
  }

  function adapterEnv(
    host: ReturnType<typeof operatorHost>,
    source: ReturnType<typeof sourceRepo>,
    buildRoot = join(host.dir, 'build-root'),
  ) {
    return {
      ...host.env,
      MITZO_SOURCE_ROOT: source.root,
      MITZO_IOS_BUILD_ROOT: buildRoot,
      MITZO_IOS_MAIN_REF: 'main',
    };
  }

  function execute(env: NodeJS.ProcessEnv, commit: string, receipt: string) {
    const run = spawnSync('bash', [adapter, 'execute', '--commit', commit, '--receipt', receipt], {
      encoding: 'utf8',
      env,
    });
    return { run, receipt: JSON.parse(readFileSync(receipt, 'utf8')) };
  }

  it('plans an upload of a main commit without building anything', () => {
    const host = operatorHost();
    const source = sourceRepo();
    const result = spawnSync('bash', [adapter, 'plan', '--commit', source.onMain], {
      encoding: 'utf8',
      env: adapterEnv(host, source),
    });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      kind: 'ios-testflight',
      ok: true,
      commit: source.onMain,
      subject: 'feat(ios): release candidate',
      version: '1.1.0',
      runs: ['scripts/deploy-testflight.sh', '--commit', source.onMain],
      failedChecks: [],
    });
    expect(existsSync(host.log)).toBe(false);
    expect(existsSync(join(host.dir, 'build-root'))).toBe(false);
  });

  it.each([
    ['an unknown commit', 'unknown_commit', () => ({}), '0123456789abcdef'],
    [
      'a source root that is not a git checkout',
      'source_not_git',
      (host: ReturnType<typeof operatorHost>) => ({ MITZO_SOURCE_ROOT: host.dir }),
      undefined,
    ],
    [
      'an unreachable origin',
      'fetch_failed',
      (host: ReturnType<typeof operatorHost>, source: ReturnType<typeof sourceRepo>) => {
        source.git('remote', 'add', 'origin', join(host.dir, 'missing-remote.git'));
        return {};
      },
      undefined,
    ],
  ] as const)('prints a not-ready JSON plan for %s', (_label, check, overrides, commit) => {
    const host = operatorHost();
    const source = sourceRepo();
    const env = { ...adapterEnv(host, source), ...overrides(host, source) };
    const result = spawnSync('bash', [adapter, 'plan', '--commit', commit ?? source.onMain], {
      encoding: 'utf8',
      env,
    });
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      kind: 'ios-testflight',
      ok: false,
      failedChecks: [check],
    });
  });

  it('refuses to execute a commit that is not on main and records the stage', () => {
    const host = operatorHost();
    const source = sourceRepo();
    const env = adapterEnv(host, source);
    const plan = spawnSync('bash', [adapter, 'plan', '--commit', source.offMain], {
      encoding: 'utf8',
      env,
    });
    expect(plan.status).toBe(1);
    expect(JSON.parse(plan.stdout)).toMatchObject({ ok: false, failedChecks: ['commit_on_main'] });

    const { run, receipt } = execute(env, source.offMain, join(host.dir, 'receipt.json'));
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('plan checks failed: commit_on_main');
    expect(receipt).toMatchObject({
      outcome: 'failed',
      stage: 'preflight',
      buildSha: source.offMain,
    });
    expect(existsSync(join(host.dir, 'build-root'))).toBe(false);
  });

  it('waits for a live upload but reclaims the lock of one that died', () => {
    const host = operatorHost();
    const source = sourceRepo();
    const env = adapterEnv(host, source);
    mkdirSync(host.lockDir);
    writeFileSync(join(host.lockDir, 'pid'), `${process.pid}\n`);
    const live = execute(env, source.onMain, join(host.dir, 'live.json'));
    expect(live.run.stderr).toContain('another TestFlight upload (pid');
    expect(live.receipt).toMatchObject({ outcome: 'failed', stage: 'preflight' });
    expect(readFileSync(join(host.lockDir, 'pid'), 'utf8').trim()).toBe(`${process.pid}`);

    writeFileSync(join(host.lockDir, 'pid'), `${DEAD_PID}\n`);
    const stale = execute(env, source.onMain, join(host.dir, 'stale.json'));
    expect(stale.run.stderr).toContain(`reclaiming the lock of dead upload ${DEAD_PID}`);
    // Past the lock and the worktree; the stub npm then fails dependency setup.
    expect(stale.receipt).toMatchObject({ outcome: 'failed', stage: 'dependencies' });
    expect(existsSync(host.lockDir)).toBe(false);
  });

  it('reuses only the build worktree it created and never resets another checkout', () => {
    const host = operatorHost();
    const source = sourceRepo();
    const buildRoot = join(host.dir, 'build-root');
    const first = execute(
      adapterEnv(host, source, buildRoot),
      source.onMain,
      join(host.dir, 'a.json'),
    );
    expect(first.receipt).toMatchObject({ stage: 'dependencies' });
    const again = execute(
      adapterEnv(host, source, buildRoot),
      source.onMain,
      join(host.dir, 'b.json'),
    );
    expect(again.receipt).toMatchObject({ stage: 'dependencies' });

    const foreign = join(host.dir, 'agent-worktree');
    source.git('worktree', 'add', '--quiet', '--detach', foreign, source.offMain);
    writeFileSync(join(foreign, 'agent-work.txt'), 'uncommitted');
    writeFileSync(join(source.root, 'operator-work.txt'), 'uncommitted');
    for (const target of [source.root, foreign, join(source.root, 'frontend')]) {
      const refused = execute(
        adapterEnv(host, source, target),
        source.onMain,
        join(host.dir, 'c.json'),
      );
      expect(refused.run.stderr).toContain('is not the runner-owned build worktree');
      expect(refused.receipt).toMatchObject({ outcome: 'failed', stage: 'prepare-worktree' });
    }
    expect(readFileSync(join(foreign, 'agent-work.txt'), 'utf8')).toBe('uncommitted');
    expect(readFileSync(join(source.root, 'operator-work.txt'), 'utf8')).toBe('uncommitted');
    expect(source.git('rev-parse', 'HEAD')).toBe(source.onMain);
  });

  it('accepts only plan or execute with a hex commit', () => {
    expect(spawnSync('bash', [adapter, 'run', '--commit', 'abc1234']).status).toBe(2);
    expect(spawnSync('bash', [adapter, 'plan', '--commit', '$(touch /tmp/x)']).status).toBe(2);
  });
});
