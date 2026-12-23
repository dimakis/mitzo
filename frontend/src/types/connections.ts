export type ConnectionStatus =
  'provisioning' | 'needs_attention' | 'active' | 'rotating' | 'revoking' | 'revoked';

export interface GoogleWorkspaceHealth {
  health: 'ready' | 'needs_sign_in' | 'unavailable' | 'not_configured';
  expiresAt: number | null;
  slidesEditing: boolean;
  documentsEditing?: boolean;
}

export interface ManagedConnection {
  id: string;
  templateId: string;
  templateVersion: number;
  /** Reviewed nonsecret form metadata, available even if the setup catalog fails. */
  credentialFields?: ConnectionCredentialField[];
  /** Reviewed capability references stay visible during setup-catalog outages. */
  capabilityTemplates?: Array<{ id: string; version: number }>;
  label: string;
  status: ConnectionStatus;
  revision: number;
  endpoint: string;
  publicConfig: Record<string, string | string[]>;
  desiredAccountIds: string[];
  identity: string | null;
  verifiedAt: number | null;
  errorCode: string | null;
}

export type ProviderRisk = 'read-only' | 'bounded-write' | 'operator-defined';
export type ConnectionFieldKind = 'string' | 'email' | 'url' | 'string-list' | 'enum-list';

export interface ConnectionCredentialField {
  key: string;
  label: string;
  description: string;
  style: 'bearer-token' | 'api-token' | 'basic' | 'oauth2';
  secret: true;
  required: boolean;
}

export interface ConnectionField {
  key: string;
  label: string;
  description: string;
  kind: ConnectionFieldKind;
  required: boolean;
  choices?: string[];
}

export interface ConnectionTemplate {
  id: string;
  version: number;
  label: string;
  category: 'source-control' | 'productivity' | 'data' | 'custom-api';
  description: string;
  risk: ProviderRisk;
  credentialFields: ConnectionCredentialField[];
  connectionFields: ConnectionField[];
  capabilityTemplates: Array<{ id: string; version: number }>;
  /** Set by the server from the active gateway's supported template versions. */
  available: boolean;
  guidance?: { body: string; href: string; linkLabel: string };
}

export interface ConnectionCapability {
  id: string;
  version: number;
  label: string;
  description: string;
  connectionTemplates: Array<{ id: string; version: number }>;
  approval: 'always' | 'explicit-intent';
  idempotency: 'required';
}

export interface ConnectionTemplateCatalog {
  templates: ConnectionTemplate[];
  capabilities: ConnectionCapability[];
}

export interface ConnectionAuditEntry {
  id: string;
  operation: string;
  outcome: string;
  affectedRefs: string[];
  createdAt: number;
}

export interface ConnectionCapabilityGrant {
  id: string;
  connectionId: string;
  connectionRevision: number;
  capabilityId: string;
  capabilityVersion: number;
  accountIds: string[];
  status: 'active' | 'revoked';
}

export interface ConnectionsCatalog {
  openAIAccountsManaged?: boolean;
  openAIKeysManaged?: boolean;
  googleWorkspaceManaged?: boolean;
  connections: ManagedConnection[];
  legacy: Array<{ id: string; label: string; management: string }>;
  /** Set when the operator-managed provider read failed; `legacy` is then not authoritative. */
  legacyUnavailable?: boolean;
  eligibleAccounts: string[];
  eligibleAccountsByTemplate?: Record<string, string[]>;
  appliesTo: string;
}

export interface ConnectionsViewProps {
  mode?:
    | 'add'
    | 'manage'
    | 'personal'
    | 'google'
    | 'legacy'
    | 'openai'
    | 'openai-add'
    | 'claude'
    | 'keychain'
    | 'api';
  connectionId?: string;
}

export interface EnrolledOpenAIAccount {
  id: string;
  requestId?: string;
  label: string;
  /** User-declared purpose; not a verified project identifier. */
  projectLabel: string;
  state: string;
  endpoint?: string;
  errorCode?: string;
  protocol?: 'responses' | 'messages';
  models?: { id: string; label: string }[];
}

export interface OpenAIKeyHealth {
  accountId: string;
  label: string;
  health: 'not_verified' | 'ready' | 'needs_attention' | 'unavailable';
  revision: string;
  canSynchronize: boolean;
  errorCode: string | null;
  verifiedAt: number | null;
}
