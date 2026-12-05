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
const deployScript = join(repo, 'scripts/deploy-testflight.sh');
const adapter = join(repo, 'scripts/operator-actions/ios-testflight.sh');
const project = join(repo, 'frontend/ios/App/App.xcodeproj');
const fastfile = join(repo, 'frontend/ios/fastlane/Fastfile');
const ISSUER = '00000000-1111-2222-3333-444444444444';
const KEY_MATERIAL = 'NOT-A-REAL-PRIVATE-KEY-MATERIAL';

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

/** Stub fastlane/xcodebuild/npm plus an operator config and a fake API key. */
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
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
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
  return { dir, log, config, env };
}

function head(cwd = repo): string {
  return spawnSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).stdout.trim();
}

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
    const result = spawnSync('bash', [deployScript, '--check'], {
      encoding: 'utf8',
      env: host.env,
    });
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
    const result = spawnSync('bash', [deployScript, '--check'], {
      encoding: 'utf8',
      env: host.env,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('deploy-testflight[config]: set ASC_ISSUER_ID');
    expect(existsSync(host.log)).toBe(false);
  });

  it('rejects unknown config keys instead of sourcing the file', () => {
    const host = operatorHost();
    writeFileSync(host.config, `ASC_ISSUER_ID=${ISSUER}\nFASTLANE_PASSWORD=nope\n`);
    const result = spawnSync('bash', [deployScript, '--check'], {
      encoding: 'utf8',
      env: host.env,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("unsupported key 'FASTLANE_PASSWORD'");
  });

  it('uploads with the commit SHA and version and returns the fastlane receipt', () => {
    const host = operatorHost(
      'printf \'{\\n  "kind": "ios-testflight",\\n  "outcome": "uploaded",\\n  "version": "%s",\\n  "buildNumber": "7",\\n  "buildSha": "%s"\\n}\\n\' "$MITZO_IOS_MARKETING_VERSION" "$MITZO_BUILD_SHA" > "$MITZO_TESTFLIGHT_RECEIPT"',
    );
    const receipt = join(host.dir, 'receipt.json');
    const result = spawnSync(
      'bash',
      [deployScript, '--skip-build', '--allow-dirty', '--receipt', receipt],
      {
        encoding: 'utf8',
        env: host.env,
      },
    );
    expect(result.status, result.stderr).toBe(0);
    const sha = head();
    expect(readFileSync(host.log, 'utf8').trim()).toBe(
      `beta|apple_id=|password=|asp=|ci=1|key=ABCDE12345|version=1.1.0|sha=${sha}`,
    );
    expect(JSON.parse(readFileSync(receipt, 'utf8'))).toMatchObject({
      outcome: 'uploaded',
      version: '1.1.0',
      buildNumber: '7',
      buildSha: sha,
    });
  });

  it('records the failed stage when fastlane fails', () => {
    const host = operatorHost('exit 3');
    const receipt = join(host.dir, 'receipt.json');
    const result = spawnSync(
      'bash',
      [deployScript, '--skip-build', '--allow-dirty', '--receipt', receipt],
      {
        encoding: 'utf8',
        env: host.env,
      },
    );
    expect(result.status).toBe(1);
    expect(JSON.parse(readFileSync(receipt, 'utf8'))).toMatchObject({
      kind: 'ios-testflight',
      outcome: 'failed',
      stage: 'archive-upload',
      buildSha: head(),
    });
  });

  it('refuses a commit that is not HEAD', () => {
    const host = operatorHost();
    const result = spawnSync(
      'bash',
      [
        deployScript,
        '--skip-build',
        '--commit',
        'HEAD~0^{tree}',
        '--receipt',
        join(host.dir, 'r.json'),
      ],
      { encoding: 'utf8', env: host.env },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('deploy-testflight[source]');
    expect(existsSync(host.log)).toBe(false);
  });
});

describe('operator-action adapter: ios-testflight', () => {
  function sourceRepo() {
    const root = temp('mitzo-testflight-source-');
    const git = (...args: string[]) => {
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
        { cwd: root, encoding: 'utf8' },
      );
      expect(run.status, run.stderr).toBe(0);
      return run.stdout.trim();
    };
    git('init', '--quiet', '--initial-branch=main');
    for (const file of [
      'frontend/ios/App/App.xcodeproj/project.pbxproj',
      'frontend/ios/App/App.xcodeproj/xcshareddata/xcschemes/App.xcscheme',
      'frontend/ios/fastlane/Fastfile',
    ]) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      copyFileSync(join(repo, file), join(root, file));
    }
    git('add', '.');
    git('commit', '--quiet', '-m', 'feat(ios): release candidate');
    const onMain = git('rev-parse', 'HEAD');
    git('checkout', '--quiet', '-b', 'feature');
    writeFileSync(join(root, 'extra.txt'), 'x');
    git('add', '.');
    git('commit', '--quiet', '-m', 'wip');
    const offMain = git('rev-parse', 'HEAD');
    return { root, onMain, offMain };
  }

  it('plans an upload of a main commit without building anything', () => {
    const host = operatorHost();
    const source = sourceRepo();
    const result = spawnSync('bash', [adapter, 'plan', '--commit', source.onMain], {
      encoding: 'utf8',
      env: {
        ...host.env,
        MITZO_SOURCE_ROOT: source.root,
        MITZO_IOS_BUILD_ROOT: join(host.dir, 'build-root'),
        MITZO_IOS_MAIN_REF: 'main',
      },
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

  it('refuses to execute a commit that is not on main and records the stage', () => {
    const host = operatorHost();
    const source = sourceRepo();
    const env = {
      ...host.env,
      MITZO_SOURCE_ROOT: source.root,
      MITZO_IOS_BUILD_ROOT: join(host.dir, 'build-root'),
      MITZO_IOS_MAIN_REF: 'main',
    };
    const plan = spawnSync('bash', [adapter, 'plan', '--commit', source.offMain], {
      encoding: 'utf8',
      env,
    });
    expect(plan.status).toBe(1);
    expect(JSON.parse(plan.stdout)).toMatchObject({ ok: false, failedChecks: ['commit_on_main'] });

    const receipt = join(host.dir, 'receipt.json');
    const run = spawnSync(
      'bash',
      [adapter, 'execute', '--commit', source.offMain, '--receipt', receipt],
      {
        encoding: 'utf8',
        env,
      },
    );
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('plan checks failed: commit_on_main');
    expect(JSON.parse(readFileSync(receipt, 'utf8'))).toMatchObject({
      outcome: 'failed',
      stage: 'preflight',
      buildSha: source.offMain,
    });
    expect(existsSync(join(host.dir, 'build-root'))).toBe(false);
  });

  it('accepts only plan or execute with a hex commit', () => {
    expect(spawnSync('bash', [adapter, 'run', '--commit', 'abc1234']).status).toBe(2);
    expect(spawnSync('bash', [adapter, 'plan', '--commit', '$(touch /tmp/x)']).status).toBe(2);
  });
});
