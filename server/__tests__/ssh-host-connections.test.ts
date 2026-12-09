import { inspect } from 'node:util';
import { utils } from 'ssh2';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isAllowedSshHostAddress } from '../ssh-host-address-policy.js';
import {
  SshHostConnectionError,
  SshHostConnectionStore,
  SshHostConnections,
  SshHostInputSchema,
} from '../ssh-host-connections.js';
import {
  generateSshHostKeypair,
  renderAuthorizedKeysLine,
  sshHostCommentTag,
} from '../ssh-host-keys.js';
import { KeychainUnavailableError } from '../keychain-vault.js';

const input = {
  label: 'Home VM host',
  address: '100.100.1.2',
  username: 'mitzo',
  fromRestriction: ['100.100.9.9'],
};

/** Every base64 body line of the private key: none may leave the vault call. */
function privateKeyFragments(privateKey: string) {
  return privateKey.split('\n').filter((line) => line && !line.startsWith('-----'));
}

const stores: SshHostConnectionStore[] = [];
function setup() {
  const store = new SshHostConnectionStore(':memory:');
  stores.push(store);
  const saved: string[] = [];
  const vault = {
    save: vi.fn(async (id: string, secret: string) => {
      saved.push(secret);
      return { service: `mitzo.connection.${id}`, account: 'credential' };
    }),
    link: vi.fn(async () => ({ service: 'unused', account: 'unused' })),
    read: vi.fn(async () => saved[0] ?? ''),
    remove: vi.fn(async () => {}),
  };
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const service = new SshHostConnections(store, vault, { namespace: 'default', log });
  const leaked = (value: unknown) => {
    const text = typeof value === 'string' ? value : inspect(value, { depth: 8 });
    return saved.some((key) => privateKeyFragments(key).some((line) => text.includes(line)));
  };
  return { store, vault, log, service, saved, leaked };
}
afterEach(() => stores.splice(0).forEach((s) => s.close()));

describe('SSH host keys', () => {
  it('generates an Ed25519 keypair whose public half matches the private key', () => {
    const pair = generateSshHostKeypair('mitzo-default-abc');
    const parsed = utils.parseKey(pair.privateKey);
    if (parsed instanceof Error) throw parsed;
    expect(parsed.type).toBe('ssh-ed25519');
    expect(pair.publicKey).toMatch(/^ssh-ed25519 [A-Za-z0-9+/]+=*$/);
    expect(pair.publicKey.split(' ')[1]).toBe(parsed.getPublicSSH().toString('base64'));
    expect(generateSshHostKeypair('mitzo-default-abc').publicKey).not.toBe(pair.publicKey);
  });

  it('renders a restricted authorized_keys line pinned to the controller address', () => {
    const { publicKey } = generateSshHostKeypair('t');
    const id = '5f0c3c1e-0d6a-4f0e-9d4b-2a1b3c4d5e6f';
    const tag = sshHostCommentTag('default', id, 1);
    expect(tag).toBe(`mitzo-default-${id}-k1`);
    // A rotated key gets its own tag, so its line never collides with the old one.
    expect(sshHostCommentTag('default', id, 2)).toBe(`mitzo-default-${id}-k2`);
    expect(renderAuthorizedKeysLine({ publicKey, tag, from: ['100.100.9.9', 'fd7a::1'] })).toBe(
      `restrict,from="100.100.9.9,fd7a::1" ${publicKey} ${tag}`,
    );
    expect(renderAuthorizedKeysLine({ publicKey, tag, from: [] })).toBe(
      `restrict ${publicKey} ${tag}`,
    );
  });

  it('refuses option injection through the from list, tag or key', () => {
    const { publicKey } = generateSshHostKeypair('t');
    const tag = sshHostCommentTag('default', 'abc', 1);
    for (const from of [['1.2.3.4",command="/bin/sh'], ['host.example'], ['10.0.0.1 x']])
      expect(() => renderAuthorizedKeysLine({ publicKey, tag, from })).toThrow();
    expect(() => renderAuthorizedKeysLine({ publicKey, tag: 'mitzo x', from: [] })).toThrow();
    expect(() => renderAuthorizedKeysLine({ publicKey: 'ssh-rsa AAAA', tag, from: [] })).toThrow();
    expect(() => sshHostCommentTag('Bad Namespace', 'abc', 1)).toThrow();
    expect(() => sshHostCommentTag('default', 'abc', 0)).toThrow();
    expect(() =>
      renderAuthorizedKeysLine({ publicKey, tag: 'mitzo-default-abc', from: [] }),
    ).toThrow();
  });
});

describe('SSH host address policy', () => {
  it.each([
    '10.0.0.1',
    '172.16.5.4',
    '192.168.1.198',
    '100.64.0.1',
    '100.127.255.254',
    'fd7a:115c:a1e0::1',
  ])('allows private destination %s by default', (address) => {
    expect(isAllowedSshHostAddress(address, false)).toBe(true);
  });

  it('allows public destinations only when explicitly widened', () => {
    expect(isAllowedSshHostAddress('8.8.8.8', false)).toBe(false);
    expect(isAllowedSshHostAddress('8.8.8.8', true)).toBe(true);
  });

  it.each([
    '127.0.0.1',
    '::1',
    '169.254.169.254',
    'fe80::1',
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    '::ffff:127.0.0.1',
    'localhost',
    'not-an-ip',
  ])('never allows %s, even when widened', (address) => {
    expect(isAllowedSshHostAddress(address, true)).toBe(false);
  });
});

describe('SSH host connection input', () => {
  it('applies safe defaults', () => {
    const parsed = SshHostInputSchema.parse(input);
    expect(parsed).toMatchObject({
      port: 22,
      allowPublicNetwork: false,
      commandPolicy: {
        mode: 'shell',
        entries: [],
        defaultTimeoutSeconds: 30,
        maxTimeoutSeconds: 120,
      },
    });
  });

  it.each(['host-1.tail1234.ts.net', 'lenovo', '1host.example', 'fd7a:115c:a1e0::1'])(
    'accepts the address %s',
    (address) => {
      expect(SshHostInputSchema.safeParse({ ...input, address }).success).toBe(true);
    },
  );

  it.each([
    { username: 'root; rm' },
    { username: '-oProxyCommand' },
    { address: 'localhost' },
    { address: 'ha.localhost' },
    { address: 'bad host' },
    // Numeric forms the resolver (inet_aton) turns into IPv4, e.g. 127.1 → 127.0.0.1.
    { address: '127.1' },
    { address: '2130706433' },
    { address: '0177.0.0.1' },
    { address: '10.1' },
    { address: '0x7f000001' },
    { address: '0x7f.1' },
    { port: 0 },
    { fromRestriction: ['ha.example'] },
    { commandPolicy: { defaultTimeoutSeconds: 200, maxTimeoutSeconds: 120 } },
    { commandPolicy: { maxTimeoutSeconds: 601 } },
    { commandPolicy: { entries: [{ label: 'x', argv: [], readOnly: true }] } },
    { commandPolicy: { entries: [{ label: 'x', argvPrefix: ['lsusb'], readOnly: true }] } },
  ])('rejects %o', (override) => {
    expect(SshHostInputSchema.safeParse({ ...input, ...override }).success).toBe(false);
  });
});

describe('SSH host connections', () => {
  it('stores the private key only in the vault and returns the public install line', async () => {
    const { service, store, vault, saved, leaked, log } = setup();
    const created = await service.create(input);

    expect(vault.save).toHaveBeenCalledOnce();
    expect(vault.save.mock.calls[0][0]).toBe(created.id);
    expect(saved[0]).toMatch(/^-----BEGIN OPENSSH PRIVATE KEY-----/);
    expect(created).toMatchObject({
      kind: 'ssh-host',
      status: 'pending_install',
      revision: 1,
      hostKey: null,
      address: '100.100.1.2',
      keyGeneration: 1,
      commentTag: `mitzo-default-${created.id}-k1`,
    });
    expect(created.authorizedKeysLine).toBe(
      `restrict,from="100.100.9.9" ${created.publicKey} mitzo-default-${created.id}-k1`,
    );
    expect(created).not.toHaveProperty('credentialRef');
    expect(service.get(created.id)).toEqual(created);
    expect(service.list()).toEqual([created]);

    expect(leaked(created)).toBe(false);
    expect(leaked(store.rawRows())).toBe(false);
    expect(leaked(log)).toBe(false);
  });

  it('refuses blocked address literals before generating or storing a key', async () => {
    const { service, vault } = setup();
    for (const address of ['127.0.0.1', '169.254.169.254', '8.8.8.8'])
      await expect(service.create({ ...input, address })).rejects.toMatchObject({
        code: 'destination_blocked',
      });
    expect(vault.save).not.toHaveBeenCalled();
    await expect(
      service.create({ ...input, address: '8.8.8.8', allowPublicNetwork: true }),
    ).resolves.toMatchObject({ address: '8.8.8.8', allowPublicNetwork: true });
  });

  it('reports a vault failure without persisting a record or exposing the key', async () => {
    const { service, vault, store, leaked } = setup();
    vault.save.mockImplementationOnce(async (_id: string, secret: string) => {
      void secret;
      throw new KeychainUnavailableError('unlock_on_mac');
    });
    const error = await service.create(input).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SshHostConnectionError);
    expect(error).toMatchObject({ code: 'key_unavailable' });
    expect((error as Error).message).toMatch(/Unlock Apple Keychain/);
    expect(store.rawRows()).toEqual([]);
    expect(leaked(error)).toBe(false);
  });

  it('removes the saved key when metadata cannot be stored, keeping the original failure', async () => {
    const { service, vault, store, log } = setup();
    vi.spyOn(store, 'put').mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    vault.remove.mockRejectedValueOnce(new Error('helper gone'));
    const error = await service.create(input).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'metadata_store_failed' });
    expect(vault.remove).toHaveBeenCalledWith({
      service: `mitzo.connection.${vault.save.mock.calls[0][0]}`,
      account: 'credential',
    });
    expect(store.rawRows()).toEqual([]);
    expect(log.warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ stage: 'ssh_host_create_rollback', code: 'key_remove_failed' }),
    );
  });
});
