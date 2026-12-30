// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { chatStorage, CHAT_STORAGE_CHANGED } from '../../lib/large-chat-storage';
import { useDraft, type DraftSessionAssignment } from '../useDraft';
import {
  createChatDraft,
  saveChatDraft,
  getChatDraft,
  chatDraftStorageKey,
} from '../../lib/chat-drafts';

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('useDraft', () => {
  it('clears accepted shared text while retaining recipient and original observation intent', () => {
    const draft = createChatDraft();
    draft.text = 'Accepted shared prompt';
    draft.settings.collaborationResponders = {
      collaborationId: '00000000-0000-4000-8000-000000000001',
      responders: { kind: 'selected', sessionIds: ['reviewer'] },
    };
    draft.collaborationSend = {
      collaborationId: draft.settings.collaborationResponders.collaborationId,
      authScope: 'login',
      input: {
        requestId: '00000000-0000-4000-8000-000000000002',
        expectedMembershipRevision: 1,
        expectedPolicySequence: 0,
        text: draft.text,
        responders: draft.settings.collaborationResponders.responders,
        snapshot: null,
      },
    };
    saveChatDraft(draft);
    const view = renderHook(() => useDraft(undefined, undefined, chatDraftStorageKey(draft.id)));
    let proof: ReturnType<(typeof view.result.current)[4]['capture']>;
    act(() => {
      proof = view.result.current[4].capture();
    });
    act(() => expect(view.result.current[4].consume(proof!)).toBe(true));
    expect(getChatDraft(draft.id)).toMatchObject({
      text: '',
      collaborationSend: draft.collaborationSend,
      settings: { collaborationResponders: draft.settings.collaborationResponders },
    });
  });
  it('revokes older proof when an identical edit cannot write a replacement revision', () => {
    const first = renderHook(() => useDraft('receipt-chat'));
    act(() => first.result.current[1]('Same text'));
    const proof = first.result.current[4].capture()!;
    const write = Storage.prototype.setItem;
    const fault = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key,
      value,
    ) {
      if (key.startsWith('mitzo-draft-revision:')) throw Error('Revision write unavailable');
      write.call(this, key, value);
    });
    act(() => first.result.current[1]('Same text'));
    first.unmount();
    fault.mockRestore();
    const restored = renderHook(() => useDraft('receipt-chat'));
    act(() => expect(restored.result.current[4].consume(proof)).toBe(false));
    expect(restored.result.current[0]).toBe('Same text');
  });

  it('does not persist edits under old proof while both revision replacement and revocation fail', () => {
    const view = renderHook(() => useDraft('receipt-chat'));
    act(() => view.result.current[1]('Original admitted text'));
    const proof = view.result.current[4].capture()!;
    const write = Storage.prototype.setItem;
    const remove = Storage.prototype.removeItem;
    const writeFault = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key,
      value,
    ) {
      if (key.startsWith('mitzo-draft-revision:')) throw Error('Revision write unavailable');
      write.call(this, key, value);
    });
    const removeFault = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (
      this: Storage,
      key,
    ) {
      if (key.startsWith('mitzo-draft-revision:')) throw Error('Revision revoke unavailable');
      remove.call(this, key);
    });
    act(() => {
      view.result.current[1]('Newer unsaved edit');
      view.result.current[3]();
    });
    expect(view.result.current[0]).toBe('Newer unsaved edit');
    expect(localStorage.getItem(proof.storageKey)).toBe('Original admitted text');
    writeFault.mockRestore();
    removeFault.mockRestore();
    act(() => view.result.current[3]());
    view.unmount();
    const restored = renderHook(() => useDraft('receipt-chat'));
    act(() => expect(restored.result.current[4].consume(proof)).toBe(false));
    expect(restored.result.current[0]).toBe('Newer unsaved edit');
  });
  it('preserves pending source bytes and permits an unrelated destination while assignment revocation fails', () => {
    localStorage.setItem('mitzo-draft-destination', 'Independent destination');
    const view = renderHook(
      ({ session, assignment }: { session: string; assignment: DraftSessionAssignment | null }) =>
        useDraft(session, undefined, undefined, assignment),
      {
        initialProps: {
          session: 'receipt-chat',
          assignment: null as DraftSessionAssignment | null,
        },
      },
    );
    act(() => view.result.current[1]('Original admitted text'));
    view.result.current[4].capture();
    const write = Storage.prototype.setItem,
      remove = Storage.prototype.removeItem;
    const sourceRevision = 'mitzo-draft-revision:' + encodeURIComponent('mitzo-draft-receipt-chat');
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (key === sourceRevision) throw Error('Source revision unavailable');
      write.call(this, key, value);
    });
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (this: Storage, key) {
      if (key === sourceRevision) throw Error('Source revision unavailable');
      remove.call(this, key);
    });
    act(() => view.result.current[1]('Newer unsaved source'));
    view.rerender({
      session: 'destination',
      assignment: { fromSessionId: 'receipt-chat', toSessionId: 'destination' },
    });
    expect(view.result.current[0]).toBe('Independent destination');
    expect(localStorage.getItem('mitzo-draft-receipt-chat')).toBe('Original admitted text');
    act(() => {
      view.result.current[1]('New destination edit');
      expect(view.result.current[3]()).toBe(true);
    });
    expect(localStorage.getItem('mitzo-draft-destination')).toBe('New destination edit');
  });
  it.each(['settings', 'images', 'contextBlocks'] as const)(
    'preserves a newer stored rich draft %s revision on an older receipt',
    (field) => {
      const draft = { ...createChatDraft(), text: 'Original rich draft' };
      saveChatDraft(draft);
      const view = renderHook(() => useDraft(undefined, undefined, chatDraftStorageKey(draft.id)));
      const proof = view.result.current[4].capture()!;
      const current = getChatDraft(draft.id)!;
      const updated = {
        ...current,
        ...(field === 'settings'
          ? { settings: { ...current.settings, mode: 'ask' as const } }
          : {}),
        ...(field === 'images'
          ? { images: [{ data: 'new', preview: 'new', mediaType: 'image/png' }] }
          : {}),
        ...(field === 'contextBlocks' ? { contextBlocks: ['New context'] } : {}),
      };
      saveChatDraft(updated);
      act(() => expect(view.result.current[4].consume(proof)).toBe(false));
      expect(getChatDraft(draft.id)).toMatchObject({
        text: updated.text,
        settings: updated.settings,
        images: updated.images,
        contextBlocks: updated.contextBlocks,
      });
      expect(view.result.current[0]).toBe(draft.text);
    },
  );
  it('retains exact submission proof across remount and consumes only its stored revision', () => {
    const first = renderHook(() => useDraft('receipt-chat'));
    act(() => first.result.current[1]('Submitted draft'));
    const proof = first.result.current[4].capture();
    expect(proof?.storageKey).toBe('mitzo-draft-receipt-chat');
    expect(proof?.revisionToken).toBeTruthy();
    first.unmount();
    const restored = renderHook(() => useDraft('receipt-chat'));
    expect(restored.result.current[0]).toBe('Submitted draft');
    act(() => expect(restored.result.current[4].consume(proof!)).toBe(true));
    expect(restored.result.current[0]).toBe('');
    expect(localStorage.getItem('mitzo-draft-receipt-chat')).toBeNull();
  });

  it('invalidates old proof for identical edits and foreign draft owners', () => {
    const first = renderHook(() => useDraft('receipt-chat'));
    act(() => first.result.current[1]('Same text'));
    const proof = first.result.current[4].capture()!;
    act(() => first.result.current[1]('Same text'));
    first.unmount();
    const restored = renderHook(() => useDraft('receipt-chat'));
    act(() => expect(restored.result.current[4].consume(proof)).toBe(false));
    expect(restored.result.current[0]).toBe('Same text');
    localStorage.setItem('mitzo-draft-foreign', 'Same text');
    const foreign = renderHook(() => useDraft('foreign'));
    act(() => expect(foreign.result.current[4].consume(proof)).toBe(false));
    expect(foreign.result.current[0]).toBe('Same text');
  });

  it('withholds submission proof when durable revision storage fails', () => {
    const view = renderHook(() => useDraft('receipt-chat'));
    act(() => view.result.current[1]('Keep this draft'));
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw Error('Storage unavailable');
    });
    expect(view.result.current[4].capture()).toBeUndefined();
    expect(view.result.current[0]).toBe('Keep this draft');
  });

  it('consumes a durably accepted revision on cold mount without a surviving outbox or observer', () => {
    const first = renderHook(() => useDraft('receipt-chat'));
    act(() => first.result.current[1]('Accepted before destruction'));
    const proof = first.result.current[4].capture()!;
    first.unmount();
    localStorage.setItem(
      `mitzo-draft-accepted:${encodeURIComponent(proof.storageKey)}`,
      JSON.stringify(proof),
    );
    const restored = renderHook(() => useDraft('receipt-chat'));
    expect(restored.result.current[0]).toBe('');
    expect(localStorage.getItem('mitzo-draft-receipt-chat')).toBeNull();
  });
  it('retains revision and accepted proof when draft deletion fails, then recovers on reload', () => {
    const first = renderHook(() => useDraft('receipt-chat'));
    act(() => first.result.current[1]('Keep the durable recovery identity'));
    const proof = first.result.current[4].capture()!;
    first.unmount();
    localStorage.setItem(
      `mitzo-draft-accepted:${encodeURIComponent(proof.storageKey)}`,
      JSON.stringify(proof),
    );
    const remove = Storage.prototype.removeItem;
    const fault = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (
      this: Storage,
      key,
    ) {
      if (key === proof.storageKey) throw Error('Draft deletion unavailable');
      remove.call(this, key);
    });
    const blocked = renderHook(() => useDraft('receipt-chat'));
    expect(blocked.result.current[0]).toBe('Keep the durable recovery identity');
    blocked.unmount();
    fault.mockRestore();
    const restored = renderHook(() => useDraft('receipt-chat'));
    expect(restored.result.current[0]).toBe('');
    expect(localStorage.getItem(proof.storageKey)).toBeNull();
  });

  it('owns an input arriving in the replacement commit before passive effects flush', () => {
    const original = 'Keep the original delegated worker draft.';
    const replacement = 'Keep the explicitly assigned replacement draft.';
    localStorage.setItem('mitzo-draft-original', original);
    const view = renderHook(
      ({ id }) => {
        const draft = useDraft(id, undefined, undefined, null);
        const edit = draft[1];
        useLayoutEffect(() => {
          if (id === 'replacement') edit(replacement);
        }, [id, edit]);
        return draft;
      },
      { initialProps: { id: 'original' } },
    );
    view.rerender({ id: 'replacement' });
    expect(view.result.current[0]).toBe(replacement);
    view.unmount();
    expect(localStorage.getItem('mitzo-draft-original')).toBe(original);
    expect(localStorage.getItem('mitzo-draft-replacement')).toBe(replacement);
  });

  it('promotes the current ordinary draft only for an exact authenticated session assignment', () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(
      ({ id, assignment }: { id: string; assignment?: DraftSessionAssignment }) =>
        useDraft(id, undefined, undefined, assignment),
      { initialProps: { id: 'a', assignment: undefined as DraftSessionAssignment | undefined } },
    );
    act(() => result.current[1]('Later edit before the exact assignment'));
    rerender({ id: 'b', assignment: { fromSessionId: 'a', toSessionId: 'b' } });
    expect(result.current[0]).toBe('Later edit before the exact assignment');
    expect(localStorage.getItem('mitzo-draft-b')).toBe('Later edit before the exact assignment');
    expect(localStorage.getItem('mitzo-draft-a')).toBeNull();
    act(() => result.current[2]());
    act(() => vi.advanceTimersByTime(500));
    expect(localStorage.getItem('mitzo-draft-b')).toBeNull();
  });

  it('refuses mismatched assignment and preparation ownership promotion', () => {
    localStorage.setItem('mitzo-draft-a', 'Ordinary A');
    const ordinary = renderHook(
      ({ id }) =>
        useDraft(id, undefined, undefined, { fromSessionId: 'different', toSessionId: 'b' }),
      { initialProps: { id: 'a' } },
    );
    ordinary.rerender({ id: 'b' });
    expect(ordinary.result.current[0]).toBe('');
    expect(localStorage.getItem('mitzo-draft-a')).toBe('Ordinary A');
    const preparation = renderHook(
      ({ id, scope }: { id: string; scope?: string }) =>
        useDraft(id, undefined, scope, { fromSessionId: 'a', toSessionId: 'b' }),
      { initialProps: { id: 'a', scope: 'mitzo-repository-prompt:prep-a' as string | undefined } },
    );
    act(() => preparation.result.current[1]('Preparation-owned edit'));
    preparation.rerender({ id: 'b', scope: undefined });
    expect(preparation.result.current[0]).toBe('');
    expect(localStorage.getItem('mitzo-repository-prompt:prep-a')).toBe('Preparation-owned edit');
    expect(localStorage.getItem('mitzo-draft-b')).toBeNull();
  });

  it.each(['', 'Existing B draft'])(
    'preserves ordinary A across A → B → A when B initially contains %j',
    (draftB) => {
      vi.useFakeTimers();
      if (draftB) localStorage.setItem('mitzo-draft-b', draftB);
      const { result, rerender } = renderHook(({ id }) => useDraft(id), {
        initialProps: { id: 'a' },
      });
      const draftA = 'Unsent A\n  exact spacing  ';
      act(() => result.current[1](draftA));
      rerender({ id: 'b' });
      expect(result.current[0]).toBe(draftB);
      expect(localStorage.getItem('mitzo-draft-a')).toBe(draftA);
      act(() => result.current[1]('Edited B'));
      rerender({ id: 'a' });
      expect(result.current[0]).toBe(draftA);
      expect(localStorage.getItem('mitzo-draft-b')).toBe('Edited B');
      act(() => vi.advanceTimersByTime(500));
      expect(localStorage.getItem('mitzo-draft-a')).toBe(draftA);
      expect(localStorage.getItem('mitzo-draft-b')).toBe('Edited B');
    },
  );

  it('loads the unassigned draft without migrating an assigned conversation into it', () => {
    localStorage.setItem('mitzo-draft-a', 'A draft');
    localStorage.setItem('mitzo-draft-new', 'Separate new draft');
    const { result, rerender } = renderHook(({ id }: { id?: string }) => useDraft(id), {
      initialProps: { id: 'a' as string | undefined },
    });
    rerender({ id: undefined });
    expect(result.current[0]).toBe('Separate new draft');
    expect(localStorage.getItem('mitzo-draft-a')).toBe('A draft');
    expect(localStorage.getItem('mitzo-draft-new')).toBe('Separate new draft');
  });

  it.each(['switch', 'unmount'] as const)(
    'flushes the dirty ordinary owner on immediate %s before a preparation opens',
    (transition) => {
      vi.useFakeTimers();
      localStorage.setItem('mitzo-draft-new', 'Older ordinary draft');
      const initialProps: { scope?: string } = {};
      const ordinary = renderHook(
        ({ scope }: { scope?: string }) => useDraft(undefined, undefined, scope),
        { initialProps },
      );
      const edited = 'Fresh ordinary draft\n  exact spacing  ';
      act(() => ordinary.result.current[1](edited));
      if (transition === 'switch') ordinary.rerender({ scope: 'mitzo-repository-prompt:prep-a' });
      else ordinary.unmount();
      expect(localStorage.getItem('mitzo-draft-new')).toBe(edited);
      expect(localStorage.getItem('mitzo-repository-prompt:prep-a')).toBeNull();
      act(() => vi.advanceTimersByTime(500));
      expect(localStorage.getItem('mitzo-draft-new')).toBe(edited);
    },
  );
  it.each(['switch', 'unmount'] as const)(
    'removes a user-emptied ordinary owner on immediate %s',
    (transition) => {
      vi.useFakeTimers();
      localStorage.setItem('mitzo-draft-new', 'Older ordinary draft');
      const initialProps: { scope?: string } = {};
      const ordinary = renderHook(
        ({ scope }: { scope?: string }) => useDraft(undefined, undefined, scope),
        { initialProps },
      );
      act(() => ordinary.result.current[1](''));
      if (transition === 'switch') ordinary.rerender({ scope: 'mitzo-repository-prompt:prep-a' });
      else ordinary.unmount();
      expect(localStorage.getItem('mitzo-draft-new')).toBeNull();
      act(() => vi.advanceTimersByTime(500));
      expect(localStorage.getItem('mitzo-draft-new')).toBeNull();
    },
  );

  it('flushes a preparation edit before confirmation and cancels a pending dirty flush on confirmed clear', () => {
    vi.useFakeTimers();
    const draft = renderHook(() =>
      useDraft(undefined, 'Server task', 'mitzo-repository-prompt:prep-a'),
    );
    act(() => draft.result.current[1]('Edited immediately before Send'));
    act(() => draft.result.current[3]());
    expect(localStorage.getItem('mitzo-repository-prompt:prep-a')).toBe(
      'Edited immediately before Send',
    );
    act(() => draft.result.current[1]('Edited while Send is pending'));
    act(() => draft.result.current[2]());
    draft.unmount();
    act(() => vi.advanceTimersByTime(500));
    expect(localStorage.getItem('mitzo-repository-prompt:prep-a')).toBeNull();
  });
  it('restores an explicitly empty preparation draft after a debounced user edit and reload', () => {
    vi.useFakeTimers();
    const first = renderHook(() =>
      useDraft(undefined, 'Server task', 'mitzo-repository-prompt:prep-a'),
    );
    act(() => first.result.current[1](''));
    act(() => vi.advanceTimersByTime(500));
    expect(localStorage.getItem('mitzo-repository-prompt:prep-a')).toBe('');
    first.unmount();
    const reopened = renderHook(() =>
      useDraft(undefined, 'Server task', 'mitzo-repository-prompt:prep-a'),
    );
    expect(reopened.result.current[0]).toBe('');
    act(() => reopened.result.current[2]());
    expect(localStorage.getItem('mitzo-repository-prompt:prep-a')).toBeNull();
  });
  it.each(['unmount', 'switch'] as const)(
    'flushes an empty preparation edit on immediate %s without resurrecting the server task',
    (transition) => {
      vi.useFakeTimers();
      localStorage.setItem('mitzo-draft-new', 'ordinary draft');
      const first = renderHook(({ scope }) => useDraft(undefined, 'Server task', scope), {
        initialProps: { scope: 'mitzo-repository-prompt:prep-a' },
      });
      act(() => first.result.current[1](''));
      if (transition === 'unmount') first.unmount();
      else first.rerender({ scope: 'mitzo-repository-prompt:prep-b' });
      expect(localStorage.getItem('mitzo-repository-prompt:prep-a')).toBe('');
      const reopened = renderHook(() =>
        useDraft(undefined, 'Server task', 'mitzo-repository-prompt:prep-a'),
      );
      expect(reopened.result.current[0]).toBe('');
      act(() => vi.advanceTimersByTime(500));
      expect(localStorage.getItem('mitzo-repository-prompt:prep-a')).toBe('');
      expect(localStorage.getItem('mitzo-draft-new')).toBe('ordinary draft');
    },
  );
  it('edits and clears only a preparation-owned key while preserving the ordinary draft bytes', () => {
    vi.useFakeTimers();
    localStorage.setItem('mitzo-draft-new', 'ordinary draft\n  with spacing');
    const { result } = renderHook(() =>
      useDraft(undefined, 'Prepared task', 'mitzo-repository-prompt:prep-a'),
    );
    act(() => result.current[1]('Edited preparation task'));
    act(() => vi.advanceTimersByTime(500));
    expect(localStorage.getItem('mitzo-draft-new')).toBe('ordinary draft\n  with spacing');
    expect(localStorage.getItem('mitzo-repository-prompt:prep-a')).toBe('Edited preparation task');
    act(() => result.current[2]());
    expect(localStorage.getItem('mitzo-repository-prompt:prep-a')).toBeNull();
    expect(localStorage.getItem('mitzo-draft-new')).toBe('ordinary draft\n  with spacing');
  });
  it('recovers preparation edits on reload instead of replacing them with the server draft', () => {
    localStorage.setItem('mitzo-repository-prompt:prep-a', 'Reviewed edit');
    const { result } = renderHook(() =>
      useDraft(undefined, 'Original server task', 'mitzo-repository-prompt:prep-a'),
    );
    expect(result.current[0]).toBe('Reviewed edit');
  });
  it('keeps preparation keys isolated across immediate route changes and late debounces', () => {
    vi.useFakeTimers();
    localStorage.setItem('mitzo-draft-new', 'ordinary draft');
    const { result, rerender } = renderHook(
      ({ scope, initial }) => useDraft(undefined, initial, scope),
      { initialProps: { scope: 'mitzo-repository-prompt:prep-a', initial: 'Task A' } },
    );
    act(() => result.current[1]('Edit A'));
    rerender({ scope: 'mitzo-repository-prompt:prep-b', initial: 'Task B' });
    expect(result.current[0]).toBe('Task B');
    act(() => result.current[1]('Edit B'));
    act(() => vi.advanceTimersByTime(500));
    expect(localStorage.getItem('mitzo-repository-prompt:prep-a')).toBe('Edit A');
    expect(localStorage.getItem('mitzo-repository-prompt:prep-b')).toBe('Edit B');
    expect(localStorage.getItem('mitzo-draft-new')).toBe('ordinary draft');
  });
  it('does not migrate an ordinary draft into the assigned repository conversation', () => {
    localStorage.setItem('mitzo-draft-new', 'ordinary unsent task');
    const initialProps: { sessionId?: string; scope?: string } = {
      sessionId: undefined,
      scope: 'mitzo-repository-prompt:prep-a',
    };
    const { result, rerender } = renderHook(
      ({ sessionId, scope }: { sessionId?: string; scope?: string }) =>
        useDraft(sessionId, 'Prepared task', scope),
      { initialProps },
    );
    act(() => result.current[2]());
    rerender({ sessionId: 'repository-chat', scope: undefined });
    expect(localStorage.getItem('mitzo-draft-new')).toBe('ordinary unsent task');
    expect(localStorage.getItem('mitzo-draft-repository-chat')).toBeNull();
    expect(result.current[0]).not.toBe('ordinary unsent task');
  });
  it('initializes with empty string when no draft exists', () => {
    const { result } = renderHook(() => useDraft('sess-1'));
    expect(result.current[0]).toBe('');
  });

  it('uses initialText when provided', () => {
    const { result } = renderHook(() => useDraft('sess-1', 'hello'));
    expect(result.current[0]).toBe('hello');
  });

  it('restores draft from localStorage', () => {
    localStorage.setItem('mitzo-draft-sess-2', 'saved draft');
    const { result } = renderHook(() => useDraft('sess-2'));
    expect(result.current[0]).toBe('saved draft');
  });

  it('prefers initialText over saved draft', () => {
    localStorage.setItem('mitzo-draft-sess-3', 'old draft');
    const { result } = renderHook(() => useDraft('sess-3', 'new text'));
    expect(result.current[0]).toBe('new text');
  });

  it('persists text to localStorage after debounce', async () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useDraft('sess-4'));

    act(() => result.current[1]('work in progress'));
    // Not yet saved
    expect(localStorage.getItem('mitzo-draft-sess-4')).toBeNull();

    // Advance past debounce
    act(() => vi.advanceTimersByTime(500));
    expect(localStorage.getItem('mitzo-draft-sess-4')).toBe('work in progress');

    vi.useRealTimers();
  });

  it('clears draft from state and localStorage', async () => {
    vi.useFakeTimers();
    localStorage.setItem('mitzo-draft-sess-5', 'draft');
    const { result } = renderHook(() => useDraft('sess-5'));

    expect(result.current[0]).toBe('draft');

    act(() => result.current[2]()); // clearDraft
    expect(result.current[0]).toBe('');
    expect(localStorage.getItem('mitzo-draft-sess-5')).toBeNull();

    vi.useRealTimers();
  });

  it('removes localStorage entry when text is emptied', async () => {
    vi.useFakeTimers();
    localStorage.setItem('mitzo-draft-sess-6', 'old');
    const { result } = renderHook(() => useDraft('sess-6'));

    act(() => result.current[1](''));
    act(() => vi.advanceTimersByTime(500));
    expect(localStorage.getItem('mitzo-draft-sess-6')).toBeNull();

    vi.useRealTimers();
  });

  it('uses "new" key when sessionId is undefined', () => {
    localStorage.setItem('mitzo-draft-new', 'unsent prompt');
    const { result } = renderHook(() => useDraft(undefined));
    expect(result.current[0]).toBe('unsent prompt');
  });

  it('migrates draft when sessionId changes from undefined to a real ID', () => {
    vi.useFakeTimers();
    localStorage.setItem('mitzo-draft-new', 'draft in progress');
    const { result, rerender } = renderHook(({ id }: { id: string | undefined }) => useDraft(id), {
      initialProps: { id: undefined as string | undefined },
    });

    expect(result.current[0]).toBe('draft in progress');
    act(() => result.current[1]('Edited just before assignment'));

    // Simulate the session getting assigned a real ID
    rerender({ id: 'sess-real' });

    // Draft should have migrated to the new key
    expect(localStorage.getItem('mitzo-draft-sess-real')).toBe('Edited just before assignment');
    expect(result.current[0]).toBe('Edited just before assignment');
    // Old key should be removed
    expect(localStorage.getItem('mitzo-draft-new')).toBeNull();

    vi.useRealTimers();
  });
});

it('offers plain text to asynchronous storage before the debounce or pagehide boundary', () => {
  vi.useFakeTimers();
  vi.spyOn(chatStorage, 'asynchronous', 'get').mockReturnValue(true);
  const first = renderHook(() => useDraft('async-edit'));
  act(() => first.result.current[1]('Keep the newest unsent edit'));
  expect(localStorage.getItem('mitzo-draft-async-edit')).toBe('Keep the newest unsent edit');
});

it('offers a shared next draft before unload while preserving the original uncertain send', () => {
  vi.useFakeTimers();
  vi.spyOn(chatStorage, 'asynchronous', 'get').mockReturnValue(true);
  const draft = createChatDraft();
  draft.settings.collaborationResponders = {
    collaborationId: '00000000-0000-4000-8000-000000000001',
    responders: { kind: 'selected', sessionIds: ['reviewer'] },
  };
  draft.collaborationSend = {
    collaborationId: draft.settings.collaborationResponders.collaborationId,
    authScope: 'login',
    input: {
      requestId: '00000000-0000-4000-8000-000000000002',
      expectedMembershipRevision: 1,
      expectedPolicySequence: 0,
      text: 'The original prompt remains uncertain.',
      responders: draft.settings.collaborationResponders.responders,
      snapshot: null,
    },
    stopRequested: true,
  };
  draft.images = [{ data: 'image', preview: 'preview', mediaType: 'image/png' }];
  draft.contextBlocks = ['Retained next-message context'];
  draft.collaborationContext = {
    collaborationId: draft.settings.collaborationResponders.collaborationId,
    authScope: 'login',
    form: {
      mode: 'selected',
      purpose: 'Next prompt',
      brief: 'Reviewed brief',
      messageIds: [],
      artifacts: [{ artifactId: 'saved-review', revision: 2, sha256: 'b'.repeat(64) }],
    },
    snapshot: { snapshotId: '00000000-0000-4000-8000-000000000003', sha256: 'a'.repeat(64) },
    attached: true,
  };
  expect(saveChatDraft(draft)).toBe(true);
  const key = chatDraftStorageKey(draft.id);
  const view = renderHook(() => useDraft(undefined, undefined, key));
  const proof = view.result.current[4].capture()!;
  act(() => view.result.current[1]('Keep the next draft while the other agent is uncertain.'));
  // No timer advancement, pagehide, unmount or explicit flush may initiate this save.
  expect(getChatDraft(draft.id)).toMatchObject({
    text: 'Keep the next draft while the other agent is uncertain.',
    settings: draft.settings,
    images: draft.images,
    contextBlocks: draft.contextBlocks,
    collaborationSend: draft.collaborationSend,
    collaborationContext: draft.collaborationContext,
  });
  act(() => expect(view.result.current[4].consume(proof)).toBe(false));
  const restored = renderHook(() => useDraft(undefined, undefined, key));
  expect(restored.result.current[0]).toBe(
    'Keep the next draft while the other agent is uncertain.',
  );
});

describe('a composer opened before saved chats could be read', () => {
  const unavailable = () => {
    const spies = [
      vi.spyOn(chatStorage, 'loaded', 'get').mockReturnValue(false),
      ...(['getItem', 'setItem', 'setRevision', 'removeItem'] as const).map((method) =>
        vi.spyOn(chatStorage, method).mockImplementation(() => {
          throw Error('Saved chat storage is loading');
        }),
      ),
    ];
    return () => {
      for (const spy of spies) spy.mockRestore();
      act(() => void window.dispatchEvent(new Event(CHAT_STORAGE_CHANGED)));
    };
  };

  it('shows the saved draft once storage loads', () => {
    localStorage.setItem('mitzo-draft-worker', 'Saved earlier');
    const recover = unavailable();
    const view = renderHook(() => useDraft('worker'));
    expect(view.result.current[0]).toBe('');
    recover();
    expect(view.result.current[0]).toBe('Saved earlier');
  });

  it('keeps both the saved draft and what was typed without it', () => {
    localStorage.setItem('mitzo-draft-worker', 'Saved earlier');
    const recover = unavailable();
    const view = renderHook(() => useDraft('worker'));
    act(() => view.result.current[1]('Typed meanwhile'));
    recover();
    expect(view.result.current[0]).toBe('Saved earlier\n\nTyped meanwhile');
    view.unmount();
    expect(localStorage.getItem('mitzo-draft-worker')).toBe('Saved earlier\n\nTyped meanwhile');
  });

  it('does not replace a loaded draft on later storage changes', () => {
    const view = renderHook(() => useDraft('worker'));
    act(() => view.result.current[1]('Mine'));
    localStorage.setItem('mitzo-draft-worker', 'Another tab');
    act(() => void window.dispatchEvent(new Event(CHAT_STORAGE_CHANGED)));
    expect(view.result.current[0]).toBe('Mine');
  });
});
