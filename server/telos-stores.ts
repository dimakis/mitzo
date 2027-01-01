import { TelosArtifactStore } from './telos-artifact-store.js';
import { TelosItemStore } from './telos-item-store.js';
import { TelosRuntimeStore } from './telos-runtime-store.js';
import { TelosSourceApprovalStore } from './telos-source-approval-store.js';
import { TelosWorkStore } from './telos-work-store.js';

type WorkPolicy = ConstructorParameters<typeof TelosWorkStore>[1];

/**
 * The one place that opens the canonical Telos stores. Callers ask here instead
 * of constructing a store, so which process holds the store file is decided
 * once. Each call opens a store of its own, and its caller closes it.
 * `telos-stores.test.ts` fails when other server code opens one directly.
 */
export const telosStores = {
  work(path: string, policy: WorkPolicy): TelosWorkStore {
    return new TelosWorkStore(path, policy);
  },
  workReadOnly(path: string, policy: WorkPolicy): TelosWorkStore {
    return TelosWorkStore.openReadOnly(path, policy);
  },
  workForRecordRead(path: string, policy: WorkPolicy): TelosWorkStore {
    return TelosWorkStore.openForRecordRead(path, policy);
  },
  workForLifecycleListRead(path: string, policy: WorkPolicy): TelosWorkStore {
    return TelosWorkStore.openForLifecycleListRead(path, policy);
  },
  workForTeamRead(path: string, policy: WorkPolicy): TelosWorkStore {
    return TelosWorkStore.openForTeamRead(path, policy);
  },
  items(path: string, options: { readOnly?: boolean } = {}): TelosItemStore {
    return new TelosItemStore(path, options);
  },
  artifacts(path: string): TelosArtifactStore {
    return new TelosArtifactStore(path);
  },
  artifactsReadOnly(path: string): TelosArtifactStore {
    return TelosArtifactStore.openReadOnly(path);
  },
  runtime(
    path: string,
    options: { readOnly?: boolean; assertCurrentSync?: () => void } = {},
  ): TelosRuntimeStore {
    return new TelosRuntimeStore(path, options);
  },
  sourceApprovals(path: string): TelosSourceApprovalStore {
    return new TelosSourceApprovalStore(path);
  },
};
