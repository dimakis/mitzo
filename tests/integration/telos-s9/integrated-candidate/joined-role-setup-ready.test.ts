import { EventEmitter } from 'node:events';
import type { Page, Request, Response } from '@playwright/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  awaitReviewedRoleSetupNavigation,
  actToItemChatChooser,
  actToReviewedRoleSetup,
  actToRoleSetupDraft,
  actToSourcePermissionReview,
} from './joined-role-setup-ready';

const origin = 'http://127.0.0.1:4321';
const target = { origin, itemId: 'studio', role: 'lead' as const };
function review() {
  const item = { itemId: 'studio', revision: 'reviewed', title: 'Studio' };
  return {
    version: 1,
    selection: {
      version: 1,
      itemId: 'studio',
      role: 'lead',
      brief: { revision: 'reviewed', sha256: 'a'.repeat(64), text: 'Retained' },
      parentCriteria: [],
      overallGoal: { itemId: 'studio', revision: 'reviewed', text: 'Goal' },
      sources: [],
      artifacts: [],
    },
    presentationRef: { id: '48362676-9caa-4766-9d02-6a7b528cc521', sha256: 'b'.repeat(64) },
    presentation: {
      version: 1,
      contextSha256: 'c'.repeat(64),
      reviewedAt: '2026-10-28T18:00:00Z',
      item,
      overallGoal: item,
      parents: [],
      sources: [],
      artifacts: [],
    },
  };
}
function fixture() {
  const events = new EventEmitter();
  Object.assign(events, { url: () => origin + '/todos/studio?view=Chat&chooseChat=1' });
  const page = events as unknown as Page;
  const request = (
    input: unknown = { itemId: 'studio', role: 'lead' },
    url = origin + '/api/telos/work/roles/review',
    method = 'POST',
  ) => {
    const value = {
      url: () => url,
      method: () => method,
      postDataJSON: () => input,
    } as unknown as Request;
    return value;
  };
  const start = (request: Request) => events.emit('request', request);
  const respond = (
    request: Request,
    options: {
      status?: number;
      finished?: Promise<Error | null>;
      body?: unknown | Promise<unknown>;
    } = {},
  ) => {
    const response = {
      url: request.url,
      request: () => request,
      status: () => options.status ?? 200,
      finished: () => options.finished ?? Promise.resolve(null),
      json: () => Promise.resolve(options.body ?? review()),
    } as unknown as Response;
    events.emit('response', response);
  };
  return { page, events, request, start, respond };
}
afterEach(() => vi.useRealTimers());
const sourceTarget = {
  origin,
  permId: 'source-permission',
  sessionId: 'lead-chat',
  artifact: { artifactId: 'report', revision: 1, sha256: 'd'.repeat(64) },
};
const sourceUrl =
  origin + '/api/telos/work/source/permissions/source-permission?sessionId=lead-chat';
function sourceReview() {
  return {
    permId: sourceTarget.permId,
    sessionId: sourceTarget.sessionId,
    toolUseId: 'native:adopt',
    expiresAt: 1_900_000_000_000,
    proposalSha256: 'a'.repeat(64),
    operation: { kind: 'adopt', itemId: 'slice', expectedRevision: 'b'.repeat(64) },
    source: {
      conversationId: sourceTarget.sessionId,
      title: null,
      boundary: { sequence: 1, messageId: 'operator-message' },
    },
    messages: [],
    artifacts: [
      {
        ...sourceTarget.artifact,
        title: 'Role report',
        filename: 'report.md',
        sizeBytes: 50,
        createdAt: '2026-11-13T09:41:51Z',
        sessionId: 'worker-chat',
      },
    ],
    cursor: 1,
    hasMore: false,
  };
}
it('waits for fresh exact source bytes across a responsive remount before the five-second DOM checks', async () => {
  vi.useFakeTimers();
  const f = fixture();
  const old = f.request(undefined, sourceUrl, 'GET');
  f.start(old);
  let completed = false;
  const work = actToSourcePermissionReview(f.page, sourceTarget, async () => {
    f.respond(old, { body: sourceReview() });
    for (const url of [
      sourceUrl.replace(origin, 'https://foreign.invalid'),
      sourceUrl.replace('lead-chat', 'other-chat'),
    ]) {
      const wrong = f.request(undefined, url, 'GET');
      f.start(wrong);
      f.respond(wrong, { body: sourceReview() });
    }
    setTimeout(() => {
      const fresh = f.request(undefined, sourceUrl, 'GET');
      f.start(fresh);
      f.respond(fresh, { body: sourceReview() });
    }, 6000);
  }).then(() => {
    completed = true;
  });
  await vi.advanceTimersByTimeAsync(5000);
  expect(completed).toBe(false);
  await vi.advanceTimersByTimeAsync(1000);
  await work;
  expect(f.events.listenerCount('request')).toBe(0);
  expect(f.events.listenerCount('response')).toBe(0);
});
it.each([
  'status',
  'finished',
  'schema',
  'permission',
  'session',
  'conversation',
  'artifact',
  'deadline',
])('refuses invalid source remount readiness: %s', async (failure) => {
  vi.useFakeTimers();
  const f = fixture(),
    body = sourceReview();
  if (failure === 'permission') body.permId = 'other';
  if (failure === 'session') body.sessionId = 'other';
  if (failure === 'conversation') body.source.conversationId = 'other';
  if (failure === 'artifact') body.artifacts[0].sha256 = 'e'.repeat(64);
  const work = actToSourcePermissionReview(f.page, sourceTarget, async () => {
    const fresh = f.request(undefined, sourceUrl, 'GET');
    f.start(fresh);
    f.respond(fresh, {
      status: failure === 'status' ? 503 : 200,
      body: failure === 'schema' ? {} : body,
      finished:
        failure === 'deadline'
          ? new Promise(() => {})
          : Promise.resolve(failure === 'finished' ? Error('Aborted') : null),
    });
  });
  const refused = expect(work).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(10000);
  await refused;
  expect(f.events.listenerCount('request')).toBe(0);
  expect(f.events.listenerCount('response')).toBe(0);
});
it('arms before the real action and awaits complete exact review bytes within the existing ten-second contract', async () => {
  const f = fixture();
  let finish!: () => void;
  let body!: () => void;
  let completed = false;
  const finished = new Promise<null>((resolve) => {
    finish = () => resolve(null);
  });
  const bytes = new Promise<unknown>((resolve) => {
    body = () => resolve(review());
  });
  const action = vi.fn(async () => {
    expect(f.events.listenerCount('request')).toBe(1);
    const r = f.request();
    f.start(r);
    f.respond(r, { finished, body: bytes });
  });
  const work = actToReviewedRoleSetup(f.page, target, action).then(() => {
    completed = true;
  });
  await Promise.resolve();
  expect(completed).toBe(false);
  finish();
  await Promise.resolve();
  expect(completed).toBe(false);
  body();
  await work;
  expect(action).toHaveBeenCalledOnce();
  expect(f.events.listenerCount('response')).toBe(0);
  expect(f.events.listenerCount('request')).toBe(0);
});
function linkedWork() {
  return {
    itemId: 'studio',
    kind: 'work_item',
    parentId: null,
    revision: 'a'.repeat(64),
    links: [
      {
        version: 1,
        linkId: 'retained-link',
        itemId: 'studio',
        linkedAt: '2026-10-30T10:00:00Z',
        linkedBy: 'operator:offline',
        availability: 'available',
        attemptId: null,
        role: 'worker',
        conversation: { namespace: 'mitzo', conversationId: 'worker-chat' },
      },
    ],
    assignments: [],
    sources: [],
    attempts: [],
  };
}
const chooserTarget = { origin, itemId: 'studio', conversationId: 'worker-chat' };
it('observes fresh exact chooser data before applying the existing DOM assertions', async () => {
  vi.useFakeTimers();
  const f = fixture(),
    url = origin + '/api/telos/work/items/studio';
  const old = f.request(undefined, url, 'GET');
  f.start(old);
  Object.assign(f.page, { url: () => origin + '/chat/worker-chat' });
  let completed = false;
  const work = actToItemChatChooser(f.page, chooserTarget, async () => {
    const departing = f.request(undefined, url, 'GET');
    f.start(departing);
    Object.assign(f.page, { url: () => origin + '/todos/studio?view=Chat&chooseChat=1' });
    f.respond(departing, { body: linkedWork() });
    f.respond(old, { body: linkedWork() });
    for (const r of [
      f.request(undefined, url, 'POST'),
      f.request(undefined, url.replace(origin, 'https://foreign.invalid'), 'GET'),
      f.request(undefined, origin + '/api/telos/work/items/other', 'GET'),
    ]) {
      f.start(r);
      f.respond(r, { body: linkedWork() });
    }
    setTimeout(() => {
      const r = f.request(undefined, url, 'GET');
      f.start(r);
      f.respond(r, { body: linkedWork() });
    }, 6000);
  }).then(() => {
    completed = true;
  });
  await vi.advanceTimersByTimeAsync(5000);
  expect(completed).toBe(false);
  await vi.advanceTimersByTimeAsync(1000);
  await work;
  expect(f.events.listenerCount('request')).toBe(0);
  expect(f.events.listenerCount('response')).toBe(0);
});
it.each(['status', 'finished', 'schema', 'item', 'conversation', 'destination', 'deadline'])(
  'refuses invalid chooser readiness: %s',
  async (failure) => {
    vi.useFakeTimers();
    const f = fixture(),
      body = linkedWork();
    if (failure === 'item') body.itemId = 'other';
    if (failure === 'conversation') body.links[0].conversation.conversationId = 'other';
    if (failure === 'destination')
      Object.assign(f.page, { url: () => origin + '/todos/other?view=Chat&chooseChat=1' });
    const work = actToItemChatChooser(f.page, chooserTarget, async () => {
      const r = f.request(undefined, origin + '/api/telos/work/items/studio', 'GET');
      f.start(r);
      f.respond(r, {
        status: failure === 'status' ? 503 : 200,
        body: failure === 'schema' ? {} : body,
        finished:
          failure === 'deadline'
            ? new Promise(() => {})
            : Promise.resolve(failure === 'finished' ? Error('Aborted') : null),
      });
    });
    const refused = expect(work).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(10000);
    await refused;
    expect(f.events.listenerCount('request')).toBe(0);
    expect(f.events.listenerCount('response')).toBe(0);
  },
);
it('names ignored responses and the page that issued them when chooser readiness misses its deadline', async () => {
  vi.useFakeTimers();
  try {
    const f = fixture();
    const url = origin + '/api/telos/work/items/studio';
    const work = actToItemChatChooser(f.page, chooserTarget, async () => {
      Object.assign(f.page, { url: () => origin + '/chat/worker-chat?tab=1' });
      const departing = f.request(undefined, url, 'GET');
      f.start(departing);
      f.respond(departing, { body: linkedWork() });
    });
    const refused = expect(work).rejects.toThrow(
      'Browser readiness response deadline; observed API responses: ' +
        'GET /api/telos/work/items/studio 200 not-destination (page /chat/worker-chat?tab=1)',
    );
    await vi.advanceTimersByTimeAsync(10000);
    await refused;
  } finally {
    vi.useRealTimers();
  }
});
it('names API requests still in flight, with their age, when readiness misses its deadline', async () => {
  vi.useFakeTimers();
  try {
    const f = fixture();
    const work = actToReviewedRoleSetup(
      f.page,
      target,
      async () => {
        const answered = f.request(undefined, origin + '/api/auth/check', 'GET');
        f.start(answered);
        f.respond(answered, { body: {} });
        setTimeout(
          () => f.start(f.request(undefined, origin + '/api/chat/runtime/capabilities', 'GET')),
          1500,
        );
      },
      true,
    );
    const refused = expect(work).rejects.toThrow(
      'GET /api/auth/check 200 not-matching (page /todos/studio?view=Chat&chooseChat=1); ' +
        'in-flight requests: GET /api/chat/runtime/capabilities 8500ms ' +
        '(page /todos/studio?view=Chat&chooseChat=1)',
    );
    await vi.advanceTimersByTimeAsync(10000);
    await refused;
    expect(f.events.listenerCount('requestfailed')).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
describe('role-setup navigation', () => {
  const destination =
    origin + '/chat?draft=d&telosRoleItem=studio&telosRole=lead&telosRoleMode=additional';
  const navigate = (f: ReturnType<typeof fixture>, load: () => void) => {
    Object.assign(f.page, {
      goto: async () => {
        Object.assign(f.page, { url: () => destination });
        load();
      },
    });
    return awaitReviewedRoleSetupNavigation(f.page, destination);
  };

  it('starts the ten-second review deadline only after the dev app modules settle', async () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      let completed = false;
      const work = navigate(f, () => {
        // The hosted dev-module waterfall alone outlasted the old ten seconds.
        const module = f.request(undefined, origin + '/src/components/Slow.tsx', 'GET');
        f.start(module);
        setTimeout(() => f.respond(module, { body: {} }), 12_000);
        setTimeout(() => {
          const review = f.request();
          f.start(review);
          f.respond(review);
        }, 13_500);
      }).then(() => {
        completed = true;
      });
      await vi.advanceTimersByTimeAsync(11_000);
      expect(completed).toBe(false);
      await vi.advanceTimersByTimeAsync(3_000);
      await work;
      expect(completed).toBe(true);
      expect(f.events.listenerCount('request')).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('names the stuck module when the dev app never settles', async () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      const work = navigate(f, () =>
        f.start(f.request(undefined, origin + '/src/components/Never.tsx', 'GET')),
      );
      const refused = expect(work).rejects.toThrow(
        /Development app modules did not settle within 60000 ms; in-flight requests: GET \/src\/components\/Never\.tsx \d+ms/,
      );
      await vi.advanceTimersByTimeAsync(60_100);
      await refused;
      expect(f.events.listenerCount('response')).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('accepts a review that lands while modules are still loading', async () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      const work = navigate(f, () => {
        f.start(f.request(undefined, origin + '/src/components/Late.tsx', 'GET'));
        const review = f.request();
        f.start(review);
        f.respond(review);
      });
      await vi.advanceTimersByTimeAsync(10);
      await work;
    } finally {
      vi.useRealTimers();
    }
  });
});

it('labels pre-arming and non-matching responses and keeps the latest ones when many arrive', async () => {
  vi.useFakeTimers();
  try {
    const f = fixture();
    const url = origin + '/api/telos/work/items/studio';
    const old = f.request(undefined, url, 'GET');
    f.start(old);
    const work = actToItemChatChooser(f.page, chooserTarget, async () => {
      f.respond(old, { body: linkedWork() });
      Object.assign(f.page, { url: () => origin + '/chat/worker-chat' });
      for (let i = 0; i < 25; i++) {
        const background = f.request(undefined, origin + `/api/poll/${i}`, 'GET');
        f.start(background);
        f.respond(background);
      }
      Object.assign(f.page, { url: () => origin + '/todos/studio?view=Chat&chooseChat=1' });
      const other = f.request(undefined, origin + '/api/telos/work/items/other', 'GET');
      f.start(other);
      f.respond(other, { body: linkedWork() });
    });
    const refused = work.then(
      () => {
        throw Error('Expected the readiness deadline');
      },
      (error: Error) => error.message,
    );
    await vi.advanceTimersByTimeAsync(10000);
    const message = await refused;
    // 27 observations: the pre-arming read, 25 background polls and the late
    // non-matching destination read. The oldest seven are summarized.
    expect(message).toContain('observed API responses: (7 earlier omitted) ');
    expect(message).not.toContain('before-arming');
    expect(message).not.toContain('/api/poll/5 ');
    expect(message).toContain('GET /api/poll/24 200 not-destination (page /chat/worker-chat)');
    expect(message).toMatch(
      /GET \/api\/telos\/work\/items\/other 200 not-matching \(page \/todos\/studio\?view=Chat&chooseChat=1\); in-flight requests: none$/,
    );
    const early = fixture();
    const before = early.request(undefined, url, 'GET');
    early.start(before);
    const first = actToItemChatChooser(early.page, chooserTarget, async () => {
      early.respond(before, { body: linkedWork() });
    }).then(
      () => '',
      (error: Error) => error.message,
    );
    await vi.advanceTimersByTimeAsync(10000);
    expect(await first).toContain('GET /api/telos/work/items/studio 200 before-arming');
  } finally {
    vi.useRealTimers();
  }
});
it('ignores old requests, foreign origin/item/role and non-POST responses before the fresh clicked review', async () => {
  const f = fixture();
  const old = f.request();
  f.start(old);
  let completed = false;
  const work = actToReviewedRoleSetup(f.page, target, async () => {
    f.respond(old);
    for (const r of [
      f.request({ itemId: 'other', role: 'lead' }),
      f.request({ itemId: 'studio', role: 'advisor' }),
      f.request(undefined, 'https://foreign.invalid/api/telos/work/roles/review'),
      f.request(undefined, undefined, 'GET'),
    ]) {
      f.start(r);
      f.respond(r);
    }
  }).then(() => {
    completed = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(completed).toBe(false);
  const r = f.request();
  f.start(r);
  f.respond(r);
  await work;
  expect(f.events.listenerCount('request')).toBe(0);
});
it.each(['status', 'finished', 'schema', 'response-identity'])(
  'rejects a fresh exact response with invalid %s',
  async (failure) => {
    const f = fixture();
    const body = review();
    if (failure === 'response-identity') {
      body.selection.role = 'advisor';
    }
    await expect(
      actToReviewedRoleSetup(f.page, target, async () => {
        const r = f.request();
        f.start(r);
        f.respond(r, {
          status: failure === 'status' ? 409 : 200,
          finished: Promise.resolve(failure === 'finished' ? Error('Aborted') : null),
          body: failure === 'schema' ? {} : body,
        });
      }),
    ).rejects.toThrow();
    expect(f.events.listenerCount('request')).toBe(0);
  },
);
it('the fixed ten-second deadline includes a response body that never finishes', async () => {
  vi.useFakeTimers();
  const f = fixture();
  const work = actToReviewedRoleSetup(f.page, target, async () => {
    const r = f.request();
    f.start(r);
    f.respond(r, { finished: new Promise(() => {}) });
  });
  const rejected = expect(work).rejects.toThrow('response deadline');
  await vi.advanceTimersByTimeAsync(10000);
  await rejected;
  expect(f.events.listenerCount('request')).toBe(0);
});
it('preserves action failures and removes the freshness listener', async () => {
  vi.useFakeTimers();
  const f = fixture();
  await expect(
    actToReviewedRoleSetup(f.page, target, async () => {
      throw Error('Click failed');
    }),
  ).rejects.toThrow('Click failed');
  expect(f.events.listenerCount('request')).toBe(0);
  await vi.advanceTimersByTimeAsync(10000);
});

it('waits past the former five-second rendering race without extending its ten-second review deadline', async () => {
  vi.useFakeTimers();
  const f = fixture();
  let completed = false;
  const work = actToReviewedRoleSetup(f.page, target, async () => {
    setTimeout(() => {
      const r = f.request();
      f.start(r);
      f.respond(r);
    }, 6000);
  }).then(() => {
    completed = true;
  });
  await vi.advanceTimersByTimeAsync(5000);
  expect(completed).toBe(false);
  await vi.advanceTimersByTimeAsync(1000);
  await work;
  expect(f.events.listenerCount('response')).toBe(0);
  expect(f.events.listenerCount('request')).toBe(0);
});

it('arms before configuration but gives only the review phase its existing ten-second deadline', async () => {
  vi.useFakeTimers();
  const f = fixture();
  let finish!: () => void;
  let completed = false;
  const finished = new Promise<null>((yes) => {
    finish = () => yes(null);
  });
  const work = actToReviewedRoleSetup(f.page, target, async () => {
    // These stand for several unchanged independently bounded settings clicks.
    await new Promise<void>((yes) => setTimeout(yes, 12000));
    const r = f.request();
    f.start(r);
    f.respond(r, { finished });
  }).then(() => {
    completed = true;
  });
  await vi.advanceTimersByTimeAsync(12000);
  expect(completed).toBe(false);
  await vi.advanceTimersByTimeAsync(9000);
  expect(completed).toBe(false);
  finish();
  await work;
  expect(f.events.listenerCount('request')).toBe(0);
  expect(f.events.listenerCount('response')).toBe(0);
});
function inventory() {
  return {
    version: 1,
    authority: 'configuration-only',
    defaultLocation: 'openshell',
    capabilityRevision: 'offline',
    accounts: [],
    targets: [],
    routes: [],
    locations: [],
    agentProfiles: [],
  };
}
it('waits for a fresh new-draft inventory while ignoring old or session-specific reads', async () => {
  const f = fixture();
  const url = origin + '/api/chat/runtime/capabilities?workspaceDefaults=1';
  const old = f.request(undefined, url, 'GET');
  f.start(old);
  let completed = false;
  const work = actToRoleSetupDraft(f.page, origin, async () => {
    f.respond(old, { body: inventory() });
    for (const path of [
      url + '&sessionId=peer',
      url.replace(origin, 'https://foreign.invalid'),
      origin + '/api/chat/runtime/capabilities',
    ]) {
      const r = f.request(undefined, path, 'GET');
      f.start(r);
      f.respond(r, { body: inventory() });
    }
  }).then(() => {
    completed = true;
  });
  await new Promise((yes) => setTimeout(yes, 0));
  expect(completed).toBe(false);
  const r = f.request(undefined, url, 'GET');
  f.start(r);
  f.respond(r, { body: inventory() });
  await work;
  expect(f.events.listenerCount('request')).toBe(0);
  expect(f.events.listenerCount('response')).toBe(0);
});
it.each(['status', 'schema', 'body-deadline'])(
  'refuses new-draft inventory %s before settings assertions',
  async (failure) => {
    vi.useFakeTimers();
    const f = fixture();
    const work = actToRoleSetupDraft(f.page, origin, async () => {
      const r = f.request(
        undefined,
        origin + '/api/chat/runtime/capabilities?workspaceDefaults=1',
        'GET',
      );
      f.start(r);
      f.respond(r, {
        status: failure === 'status' ? 503 : 200,
        body: failure === 'schema' ? {} : inventory(),
        finished: failure === 'body-deadline' ? new Promise(() => {}) : Promise.resolve(null),
      });
    });
    const refused = expect(work).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(10000);
    await refused;
    expect(f.events.listenerCount('request')).toBe(0);
    expect(f.events.listenerCount('response')).toBe(0);
  },
);
