import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { isAbsolute, dirname } from 'node:path';
import { VertexAdcCustodySchema, type VertexAdcCustodySnapshot } from '@mitzo/protocol';
import { annotateAuthorityFailure } from './runtime-failure-diagnostics.js';
import { currentIdentity } from './volume-identity.js';
export { VertexAdcCustodySchema, type VertexAdcCustodySnapshot };
const unavailable = () => new Error('Original Vertex credential authority unavailable');
type Environment = Readonly<Record<string, string | undefined>>;
/** The reviewed route settings, before any credential file is read. */
function configured(env: Environment) {
  const path = env.GOOGLE_APPLICATION_CREDENTIALS,
    project = env.ANTHROPIC_VERTEX_PROJECT_ID,
    region = env.CLOUD_ML_REGION;
  if (
    !path ||
    !isAbsolute(path) ||
    env.CLAUDE_CODE_USE_VERTEX !== '1' ||
    !project ||
    !region ||
    Object.keys(env).some(
      (key) =>
        /^(GOOGLE_|GCLOUD_)/.test(key) && key !== 'GOOGLE_APPLICATION_CREDENTIALS' && !!env[key],
    ) ||
    [
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_AUTH_TOKEN',
      'CLAUDE_CODE_OAUTH_TOKEN',
      'GOOGLE_API_KEY',
      'GOOGLE_CLOUD_QUOTA_PROJECT',
      'GOOGLE_CLOUD_PROJECT',
      'GCLOUD_PROJECT',
    ].some((key) => !!env[key])
  )
    throw unavailable();
  return { path, project, region };
}
function observe(
  env: Environment,
  onCredentials?: (credentials: Record<string, unknown>) => void,
): VertexAdcCustodySnapshot {
  const { path, project, region } = configured(env);
  if (realpathSync(path) !== path) throw unavailable();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (
      !stat.isFile() ||
      stat.uid !== BigInt(process.getuid!()) ||
      (stat.mode & 0o777n) !== 0o600n ||
      stat.nlink !== 1n ||
      stat.size > 1048576n
    )
      throw unavailable();
    const bytes = readFileSync(fd);
    const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (
      (parsed?.universe_domain !== undefined && parsed.universe_domain !== 'googleapis.com') ||
      (parsed?.token_uri !== undefined &&
        parsed.token_uri !== 'https://oauth2.googleapis.com/token')
    )
      throw unavailable();
    if (
      !parsed ||
      !['service_account', 'authorized_user', 'external_account'].includes(parsed.type)
    )
      throw unavailable();
    if (
      parsed.type === 'authorized_user' &&
      ['client_id', 'client_secret', 'refresh_token'].some(
        (key) => typeof parsed[key] !== 'string' || !parsed[key],
      )
    )
      throw unavailable();
    if (
      parsed.type === 'service_account' &&
      ['client_email', 'private_key'].some((key) => typeof parsed[key] !== 'string' || !parsed[key])
    )
      throw unavailable();
    // External account executable/URL credential suppliers are not this file-backed contract.
    if (parsed.type === 'external_account') throw unavailable();
    const parent = lstatSync(dirname(path), { bigint: true });
    if (!parent.isDirectory() || parent.uid !== stat.uid || (parent.mode & 0o022n) !== 0n)
      throw unavailable();
    for (const current of [fstatSync(fd, { bigint: true }), lstatSync(path, { bigint: true })])
      for (const field of [
        'dev',
        'ino',
        'uid',
        'mode',
        'nlink',
        'size',
        'mtimeNs',
        'ctimeNs',
      ] as const)
        if (current[field] !== stat[field]) throw unavailable();
    onCredentials?.(parsed);
    return VertexAdcCustodySchema.parse({
      version: 1,
      project,
      region,
      adc: {
        path,
        parentDev: String(parent.dev),
        parentIno: String(parent.ino),
        dev: String(stat.dev),
        ino: String(stat.ino),
        uid: String(stat.uid),
        mode: String(stat.mode),
        nlink: String(stat.nlink),
        sha256: createHash('sha256').update(bytes).digest('hex'),
      },
    });
  } finally {
    closeSync(fd);
  }
}
export class VertexAdcCustody {
  private constructor(private readonly retained: VertexAdcCustodySnapshot) {}
  static capture(env: Environment) {
    try {
      return new VertexAdcCustody(observe(env));
    } catch {
      throw unavailable();
    }
  }
  static reopen(value: unknown, env: Environment) {
    const custody = new VertexAdcCustody(VertexAdcCustodySchema.parse(value));
    custody.assertCurrent(env);
    return custody;
  }
  snapshot() {
    return structuredClone(this.retained);
  }
  private matches(observed: VertexAdcCustodySnapshot) {
    const { adc } = this.retained;
    const parent = { dev: adc.parentDev, ino: adc.parentIno };
    return (
      JSON.stringify(observed) ===
      JSON.stringify({
        ...this.retained,
        adc: {
          ...currentIdentity(adc.path, adc),
          parentDev: currentIdentity(dirname(adc.path), parent).dev,
        },
      })
    );
  }
  credentials(env: Environment): Record<string, unknown> {
    try {
      let credentials: Record<string, unknown> | undefined;
      const observed = observe(env, (value) => {
        credentials = value;
      });
      if (!this.matches(observed) || !credentials) throw unavailable();
      return structuredClone(credentials);
    } catch {
      throw unavailable();
    }
  }
  assertCurrent(env: Environment) {
    let check = 'vertex.configuration';
    try {
      const { path, project, region } = configured(env);
      const { retained } = this;
      if (path !== retained.adc.path || project !== retained.project || region !== retained.region)
        throw unavailable();
      check = 'vertex.credential_identity';
      if (!this.matches(observe(env))) throw unavailable();
    } catch {
      throw annotateAuthorityFailure(unavailable(), check);
    }
  }
}
