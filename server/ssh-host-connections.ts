import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { z } from 'zod';
import {
  KeychainUnavailableError,
  type CredentialVault,
  type VaultReference,
} from './keychain-vault.js';
import { createLogger, type Logger } from './logger.js';
import { isAllowedSshHostAddress } from './ssh-host-address-policy.js';
import {
  generateSshHostKeypair,
  renderAuthorizedKeysLine,
  sshHostCommentTag,
  type SshHostKeypair,
} from './ssh-host-keys.js';

const DNS_NAME =
  /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
const isLocalhostName = (name: string) => name === 'localhost' || name.endsWith('.localhost');
/**
 * getaddrinfo/inet_aton turn numeric non-literals into IPv4 (`127.1`,
 * `2130706433`, `0x7f.1`), so a name whose final label is decimal or `0x` hex is
 * an address in disguise. Real TLDs are never numeric (RFC 3696 §2).
 */
const isNumericName = (name: string) => /^(\d+|0x[0-9a-f]*)$/.test(name.split('.').at(-1) ?? '');

const SshHostAddressSchema = z
  .string()
  .trim()
  .toLowerCase()
  .refine(
    (value) =>
      isIP(value) ? true : DNS_NAME.test(value) && !isLocalhostName(value) && !isNumericName(value),
    { message: 'Enter an IP address or DNS name; localhost and numeric names are not allowed' },
  );

const CommandEntrySchema = z
  .object({
    label: z.string().trim().min(1).max(120),
    /**
     * Allowlist mode admits a structured argv starting with this list (still
     * carded). A `readOnly` entry skips the card only in Auto, and only for an
     * argv element-for-element equal to it: appended arguments can make a
     * read command destructive.
     */
    argv: z.array(z.string().min(1).max(256)).min(1).max(16),
    /** Operator-declared read-only; never inferred from command text. */
    readOnly: z.boolean(),
  })
  .strict();

const CommandPolicySchema = z
  .object({
    mode: z.enum(['shell', 'allowlist', 'forced-command']).default('shell'),
    entries: z.array(CommandEntrySchema).max(64).default([]),
    defaultTimeoutSeconds: z.number().int().min(1).max(600).default(30),
    maxTimeoutSeconds: z.number().int().min(1).max(600).default(120),
  })
  .strict()
  .refine((policy) => policy.defaultTimeoutSeconds <= policy.maxTimeoutSeconds, {
    message: 'The default timeout cannot exceed the maximum',
  });

/** Operator-supplied SSH host settings. Contains no secret values. */
export const SshHostInputSchema = z
  .object({
    label: z.string().trim().min(1).max(120),
    address: SshHostAddressSchema,
    port: z.number().int().min(1).max(65_535).default(22),
    /** Portable POSIX user name; cannot start with `-`. */
    username: z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/),
    commandPolicy: CommandPolicySchema.prefault({}),
    allowPublicNetwork: z.boolean().default(false),
    /** Controller addresses for the key's `from=` option (D5). */
    fromRestriction: z
      .array(z.string().refine((value) => isIP(value) !== 0, 'IP address literals only'))
      .max(8)
      .default([]),
  })
  .strict();
export type SshHostInput = z.input<typeof SshHostInputSchema>;
type ParsedSshHostInput = z.output<typeof SshHostInputSchema>;

export interface PinnedHostKey {
  algorithm: string;
  sha256: string;
  publicKey: string;
  pinnedAt: number;
}

export interface SshHostConnection extends ParsedSshHostInput {
  id: string;
  kind: 'ssh-host';
  revision: number;
  status: 'pending_install' | 'active' | 'disabled' | 'host_key_changed' | 'deleted';
  publicKey: string;
  /** 1 for the first key; each rotation increments it and changes the tag. */
  keyGeneration: number;
  commentTag: string;
  hostKey: PinnedHostKey | null;
  credentialRef: VaultReference;
  createdAt: number;
}

export type PublicSshHostConnection = Omit<SshHostConnection, 'credentialRef'> & {
  authorizedKeysLine: string;
};

export const publicSshHostConnection = ({
  credentialRef: _ref,
  ...connection
}: SshHostConnection): PublicSshHostConnection => ({
  ...connection,
  authorizedKeysLine: renderAuthorizedKeysLine({
    publicKey: connection.publicKey,
    tag: connection.commentTag,
    from: connection.fromRestriction,
  }),
});

export type SshHostConnectionErrorCode =
  | 'invalid_input'
  | 'destination_blocked'
  | 'key_unavailable'
  | 'key_store_failed'
  | 'metadata_store_failed';

const ERROR_MESSAGES: Record<SshHostConnectionErrorCode, string> = {
  invalid_input: 'The SSH host settings are invalid',
  destination_blocked:
    'SSH hosts must use a LAN, Tailscale or private address unless public access is enabled; loopback, link-local and metadata addresses are never allowed',
  key_unavailable: 'Apple Keychain is unavailable',
  key_store_failed: 'The SSH key could not be saved to Apple Keychain',
  metadata_store_failed: 'The SSH host connection could not be saved',
};

/** Fixed, credential-free messages; the original cause is retained for logs only. */
export class SshHostConnectionError extends Error {
  constructor(
    readonly code: SshHostConnectionErrorCode,
    options?: { cause?: unknown; message?: string },
  ) {
    super(options?.message ?? ERROR_MESSAGES[code], { cause: options?.cause });
    this.name = 'SshHostConnectionError';
  }
}

/** Metadata only. The private key lives in the credential vault, never in SQLite. */
export class SshHostConnectionStore {
  private db: Database.Database;
  constructor(path: string) {
    this.db = new Database(path);
    this.db.pragma('journal_mode = WAL');
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS ssh_host_connections (id TEXT PRIMARY KEY, metadata TEXT NOT NULL)',
    );
  }
  get(id: string): SshHostConnection | undefined {
    const row = this.db.prepare('SELECT metadata FROM ssh_host_connections WHERE id=?').get(id) as
      { metadata: string } | undefined;
    return row ? JSON.parse(row.metadata) : undefined;
  }
  list(): SshHostConnection[] {
    return this.rawRows().map((row) => JSON.parse(row.metadata));
  }
  put(connection: SshHostConnection) {
    this.db
      .prepare('INSERT OR REPLACE INTO ssh_host_connections VALUES (?, ?)')
      .run(connection.id, JSON.stringify(connection));
  }
  /** Stored rows exactly as persisted, for custody assertions. */
  rawRows(): { id: string; metadata: string }[] {
    return this.db
      .prepare('SELECT id, metadata FROM ssh_host_connections ORDER BY rowid DESC')
      .all() as { id: string; metadata: string }[];
  }
  close() {
    this.db.close();
  }
}

export interface SshHostConnectionsOptions {
  /** Keychain controller namespace, used in the authorized_keys comment tag. */
  namespace: string;
  generateKeypair?: (comment: string) => SshHostKeypair;
  now?: () => number;
  log?: Logger;
}

export class SshHostConnections {
  private readonly generateKeypair: (comment: string) => SshHostKeypair;
  private readonly now: () => number;
  private readonly log: Logger;

  constructor(
    private readonly store: SshHostConnectionStore,
    private readonly vault: CredentialVault,
    private readonly options: SshHostConnectionsOptions,
  ) {
    this.generateKeypair = options.generateKeypair ?? generateSshHostKeypair;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? createLogger('ssh-host-connections');
  }

  get(id: string): PublicSshHostConnection | undefined {
    const connection = this.store.get(id);
    return connection ? publicSshHostConnection(connection) : undefined;
  }

  list(): PublicSshHostConnection[] {
    return this.store.list().map(publicSshHostConnection);
  }

  /**
   * Generates a per-connection keypair and stores the private key only in the
   * vault. The connection stays `pending_install` until the operator installs
   * the public line and pins the host key.
   */
  async create(raw: SshHostInput): Promise<PublicSshHostConnection> {
    const parsed = SshHostInputSchema.safeParse(raw);
    if (!parsed.success) throw new SshHostConnectionError('invalid_input');
    const input = parsed.data;
    if (isIP(input.address) && !isAllowedSshHostAddress(input.address, input.allowPublicNetwork))
      throw new SshHostConnectionError('destination_blocked');

    const id = randomUUID();
    const keyGeneration = 1;
    const commentTag = sshHostCommentTag(this.options.namespace, id, keyGeneration);
    const keypair = this.generateKeypair(commentTag);
    let credentialRef: VaultReference;
    try {
      credentialRef = await this.vault.save(id, keypair.privateKey);
    } catch (error: unknown) {
      this.log.error('SSH host key could not be stored', {
        stage: 'ssh_host_create_key_store',
        code: error instanceof KeychainUnavailableError ? 'key_unavailable' : 'key_store_failed',
        connectionId: id,
        cause: error instanceof Error ? error.name : 'unknown',
      });
      if (error instanceof KeychainUnavailableError)
        throw new SshHostConnectionError('key_unavailable', {
          cause: error,
          message: error.message,
        });
      throw new SshHostConnectionError('key_store_failed', { cause: error });
    }

    const connection: SshHostConnection = {
      ...input,
      id,
      kind: 'ssh-host',
      revision: 1,
      status: 'pending_install',
      publicKey: keypair.publicKey,
      keyGeneration,
      commentTag,
      hostKey: null,
      credentialRef,
      createdAt: this.now(),
    };
    try {
      this.store.put(connection);
    } catch (error: unknown) {
      this.log.error('SSH host connection metadata could not be stored', {
        stage: 'ssh_host_create_metadata',
        code: 'metadata_store_failed',
        connectionId: id,
        cause: error instanceof Error ? error.message : 'unknown',
      });
      await this.vault.remove(credentialRef).catch((cleanup: unknown) => {
        // The primary failure stands; an unreferenced Mitzo-owned item remains.
        this.log.warn('SSH host key rollback failed; remove the Keychain item manually', {
          stage: 'ssh_host_create_rollback',
          code: 'key_remove_failed',
          connectionId: id,
          keychainService: credentialRef.service,
          cause: cleanup instanceof Error ? cleanup.message : 'unknown',
        });
      });
      throw new SshHostConnectionError('metadata_store_failed', { cause: error });
    }
    this.log.info('SSH host connection created', {
      stage: 'ssh_host_create',
      connectionId: id,
      status: connection.status,
    });
    return publicSshHostConnection(connection);
  }
}
