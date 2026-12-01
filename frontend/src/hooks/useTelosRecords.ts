import { useEffect, useRef, useState } from 'react';
import { ResponseValidationError, TelosWorkApiClient, TelosWorkApiError } from '@mitzo/client';
import type { TelosWorkItem } from '@mitzo/protocol';
import { apiFetch } from '../lib/api-fetch';
import { eventBus } from '../lib/event-bus-singleton';
import { subscribeTodoLifecycleUpdates } from '../lib/todo-lifecycle-events';
import { subscribeTodoPriorityUpdates, type ConfirmedTodoPriority } from '../lib/todo-priority';
const api = new TelosWorkApiClient(apiFetch);
// Carry an acknowledged write across navigation until a record read confirms it.
const confirmations = new Map<string, ConfirmedTodoPriority>();
subscribeTodoPriorityUpdates((change) => confirmations.set(change.id, change));
interface RecordsResult {
  key: string;
  records: TelosWorkItem[];
  unavailable: string[];
  failures: { itemId: string; code: string; status?: number }[];
  loading: boolean;
  settled: boolean;
}
/** Detail reads remain independent; collection hydration uses bounded batches. */
export function useTelosRecords(
  ids: string[],
  refreshKey: string | number = 0,
  options: {
    batch?: boolean;
    seed?: TelosWorkItem[];
    loading?: boolean;
    failures?: RecordsResult['failures'];
    /** Only requested identities absent from a settled seed need exact reads. */
    readMissing?: boolean;
  } = {},
) {
  const batch = options.batch === true;
  const seeded = options.seed !== undefined;
  const requestedKey = JSON.stringify([...new Set(ids)]);
  const seededIds =
    options.readMissing && seeded ? new Set(options.seed!.map((record) => record.itemId)) : null;
  const failedIds = new Set(options.failures?.map((failure) => failure.itemId));
  const missing = seededIds ? ids.filter((id) => !seededIds.has(id) && !failedIds.has(id)) : [];
  const reading = !seeded || missing.length > 0;
  const key = JSON.stringify([...new Set(seeded ? missing : ids)]);
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<RecordsResult>();
  const latest = useRef(result);
  latest.current = result;
  const active = useRef<AbortController | null>(null);
  const pending = useRef(new Map(confirmations));
  useEffect(() => {
    if (!reading) return;
    const invalidate = () => {
      active.current?.abort();
      setRetry((value) => value + 1);
    };
    const onResume = () => {
      if (document.visibilityState === 'visible') invalidate();
    };
    const unsubscribe = eventBus.on('todo_update', invalidate);
    const lifecycle = subscribeTodoLifecycleUpdates(invalidate);
    const unsubscribePriority = subscribeTodoPriorityUpdates((change) => {
      pending.current.set(change.id, change);
      invalidate();
      setResult(
        (current) =>
          current && {
            ...current,
            records: current.records.map((record) =>
              record.itemId === change.id ? { ...record, priority: change.priority } : record,
            ),
          },
      );
    });
    document.addEventListener('visibilitychange', onResume);
    return () => {
      unsubscribe();
      lifecycle();
      unsubscribePriority();
      document.removeEventListener('visibilitychange', onResume);
    };
  }, [reading]);
  useEffect(() => {
    if (!reading || (seeded && options.loading)) return;
    const controller = new AbortController();
    active.current = controller;
    const queue = JSON.parse(key) as string[];
    const jobs = batch
      ? Array.from({ length: Math.ceil(queue.length / 100) }, (_, i) =>
          queue.slice(i * 100, i * 100 + 100),
        )
      : queue.map((id) => [id]);
    const records: TelosWorkItem[] = [];
    const unavailable: string[] = [];
    const failures: RecordsResult['failures'] = [];
    const retainedAtStart = latest.current?.key === key ? latest.current : undefined;
    const retainUntilSettled = retainedAtStart?.settled === true;
    if (retainedAtStart) setResult({ ...retainedAtStart, loading: true });
    function publish(loading: boolean) {
      if (controller.signal.aborted) return;
      setResult({
        key,
        loading,
        settled: !loading,
        records: [...records].sort((a, b) => queue.indexOf(a.itemId) - queue.indexOf(b.itemId)),
        unavailable: [...unavailable],
        failures: [...failures],
      });
    }
    function accept(record: TelosWorkItem, id: string) {
      if (record.itemId !== id) throw Error('Record identity mismatch');
      const confirmation = pending.current.get(id);
      if (confirmation) {
        // The record route is private/no-store and opens a fresh canonical
        // transaction. Save notifications abort every earlier admitted read;
        // this successful read was therefore admitted after acknowledgement.
        // Another client may already have changed the priority again. Accept
        // that authority even when it differs from our last confirmed value.
        pending.current.delete(id);
        if (confirmations.get(id) === confirmation) confirmations.delete(id);
      }
      records.push(record);
    }
    function fail(id: string, error: unknown, failure?: RecordsResult['failures'][number]) {
      if (!controller.signal.aborted) {
        unavailable.push(id);
        failures.push(
          failure ?? {
            itemId: id,
            code:
              error instanceof TelosWorkApiError
                ? error.code
                : error instanceof ResponseValidationError ||
                    (error instanceof Error && error.name === 'ZodError')
                  ? 'invalid_record'
                  : error instanceof Error && error.message === 'Record identity mismatch'
                    ? 'record_identity_mismatch'
                    : 'record_read_failed',
            ...(error instanceof TelosWorkApiError ? { status: error.status } : {}),
          },
        );
        const retained = retainedAtStart?.records.find((record) => record.itemId === id);
        const confirmation = pending.current.get(id);
        if (retained && confirmation)
          records.push({ ...retained, priority: confirmation.priority });
      }
    }
    let cursor = 0;
    async function read() {
      while (cursor < jobs.length && !controller.signal.aborted) {
        const job = jobs[cursor++];
        try {
          if (batch) {
            const page = await api.readRecords(job, controller.signal);
            if (controller.signal.aborted) return;
            for (const record of page.records) accept(record, record.itemId);
            for (const failure of page.failures) fail(failure.itemId, undefined, failure);
          } else {
            const record = await api.readRecord(job[0], controller.signal);
            if (controller.signal.aborted) return;
            accept(record, job[0]);
          }
        } catch (error) {
          for (const id of job) fail(id, error);
        }
        // Initial discovery can display each ready item without waiting for a
        // slow sibling, including after an interrupted initial read. Only a
        // previously settled snapshot is retained until its refresh settles.
        if (!retainUntilSettled) publish(true);
      }
    }
    void Promise.all(Array.from({ length: Math.min(batch ? 2 : 4, jobs.length) }, read)).then(
      () => {
        publish(false);
      },
    );
    return () => controller.abort();
  }, [key, retry, refreshKey, batch, seeded, reading, options.loading]);
  const requested = new Set(ids);
  const seedFailures = options.failures?.filter((failure) => requested.has(failure.itemId)) ?? [];
  const fetched = reading && result?.key === key ? result : undefined;
  const seededFailures = [...seedFailures, ...(fetched?.failures ?? [])];
  const seededLoading = !!options.loading || (reading && (!fetched || fetched.loading));
  const current = seeded
    ? {
        records: [
          ...options.seed!.filter((record) => requested.has(record.itemId)),
          ...(fetched?.records ?? []),
        ],
        loading: seededLoading,
        settled: !seededLoading,
        failures: seededFailures,
        unavailable: seededFailures.map((failure) => failure.itemId),
      }
    : result?.key === key
      ? result
      : undefined;
  return {
    // Conversation controls share this owner’s manual/event/resume invalidation.
    refreshKey: JSON.stringify([requestedKey, retry, refreshKey]),
    loading: current?.loading ?? true,
    initializing: !current || !current.settled,
    records: current?.records ?? [],
    unavailable: current?.unavailable ?? [],
    failures: current?.failures ?? [],
    refresh: () => {
      active.current?.abort();
      setRetry((n) => n + 1);
    },
  };
}
