import { expect as browserExpect, type Page, type Request, type Response } from '@playwright/test';
import {
  TelosSourcePermissionReviewSchema,
  TelosWorkRoleContextReviewSchema,
  TelosWorkViewSchema,
} from '@mitzo/protocol';
import { ExplicitLocalInventorySchema } from '../../../../frontend/src/lib/explicit-local-chat';
import { expect } from 'vitest';

/** Bound for loading the development app's modules, inside each journey's own
 * whole-case envelope. Only a stuck module graph should reach it. */
const APP_MODULES_TIMEOUT_MS = 60_000;

/** Source and dependency modules served on demand by the joined Vite server. */
function isDevelopmentModule(request: Request) {
  return /^\/(?:src|@vite|@id|@fs|@react-refresh|node_modules)\//.test(
    new URL(request.url()).pathname,
  );
}

/** Capture requests before the real action without treating a departing
 * document's late response as the new draft's readiness. */
function observeFreshResponse(
  page: Page,
  accepts: (response: Response) => Promise<boolean>,
  acceptsRequest: (request: Request) => boolean = () => true,
) {
  const fresh = new WeakSet<Request>();
  const requestPages = new WeakMap<Request, string>();
  // Bounded evidence for a missed deadline: which API responses arrived after
  // arming, and why each one could not prove readiness. API paths are recorded
  // without their query; the issuing page keeps its query (e.g. chooseChat=1).
  // Keep the most recent entries: the late destination read is the one that
  // matters, after background and departing-document reads.
  const ignored: string[] = [];
  let dropped = 0;
  const note = (response: Response, reason: string) => {
    const url = new URL(response.url());
    if (!url.pathname.startsWith('/api/')) return;
    const page = requestPages.get(response.request());
    ignored.push(
      `${response.request().method()} ${url.pathname} ${response.status()} ${reason}` +
        (page === undefined ? '' : ` (page ${page})`),
    );
    if (ignored.length > 20) {
      ignored.shift();
      dropped++;
    }
  };
  // Same-origin requests issued after arming that have not answered yet,
  // including on-demand Vite modules behind a lazy route. A missed deadline
  // names each with its age, so a slow read or module transform is
  // distinguishable from a request the page never issued.
  const inFlight = new Map<Request, number>();
  let lastModuleActivity = Date.now();
  let settled = false;
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const ready = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  void ready.catch(() => {});
  const onRequest = (request: Request) => {
    const current = new URL(page.url());
    requestPages.set(request, current.pathname + current.search);
    if (acceptsRequest(request)) fresh.add(request);
    if (new URL(request.url()).origin === current.origin) inFlight.set(request, Date.now());
    if (isDevelopmentModule(request)) lastModuleActivity = Date.now();
  };
  const modulesInFlight = () => [...inFlight.keys()].filter(isDevelopmentModule).length;
  const finished = (request: Request) => {
    if (isDevelopmentModule(request)) lastModuleActivity = Date.now();
  };
  const describeInFlight = () =>
    [...inFlight]
      .slice(-10)
      .map(([request, started]) => {
        const page = requestPages.get(request);
        return (
          `${request.method()} ${new URL(request.url()).pathname} ${Date.now() - started}ms` +
          (page === undefined ? '' : ` (page ${page})`)
        );
      })
      .join('; ') || 'none';
  const onRequestFailed = (request: Request) => {
    if (!inFlight.delete(request)) return;
    finished(request);
    const url = new URL(request.url());
    ignored.push(
      `${request.method()} ${url.pathname} failed ${request.failure()?.errorText ?? 'unknown'}`,
    );
    if (ignored.length > 20) {
      ignored.shift();
      dropped++;
    }
  };
  const onResponse = (response: Response) => {
    if (inFlight.delete(response.request())) finished(response.request());
    if (!fresh.has(response.request())) {
      note(response, requestPages.has(response.request()) ? 'not-destination' : 'before-arming');
      return;
    }
    void accepts(response).then((accepted) => {
      if (accepted) resolve();
      else note(response, 'not-matching');
    }, reject);
  };
  page.on('request', onRequest);
  page.on('requestfailed', onRequestFailed);
  page.on('response', onResponse);
  return {
    /** Development module loading is not the readiness under test. On hosted
     * macOS the dev app's module waterfall alone took more than ten seconds
     * (#1495 job 143073996822: at the deadline only /src modules were in
     * flight). Wait, under its own bound, until no module request has been in
     * flight for a quiet period, or readiness was already proven. */
    async modulesSettled({ quietMs = 1000, timeoutMs = APP_MODULES_TIMEOUT_MS } = {}) {
      const started = Date.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          ready,
          new Promise<void>((yes, no) => {
            const check = () => {
              if (settled) return yes();
              if (modulesInFlight() === 0 && Date.now() - lastModuleActivity >= quietMs)
                return yes();
              if (Date.now() - started >= timeoutMs)
                return no(
                  Error(
                    `Development app modules did not settle within ${timeoutMs} ms; in-flight requests: ` +
                      describeInFlight(),
                  ),
                );
              timer = setTimeout(check, 100);
            };
            check();
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
    async wait() {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          ready,
          new Promise<void>((_, no) => {
            timer = setTimeout(
              () =>
                no(
                  Error(
                    'Browser readiness response deadline; observed API responses: ' +
                      (dropped ? `(${dropped} earlier omitted) ` : '') +
                      (ignored.length ? ignored.join('; ') : 'none') +
                      '; in-flight requests: ' +
                      describeInFlight(),
                  ),
                ),
              10_000,
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
    close() {
      settled = true;
      page.off('request', onRequest);
      page.off('requestfailed', onRequestFailed);
      page.off('response', onResponse);
    },
  };
}

/** Chooser navigation loads the canonical item before mounting its work read.
 * Observe that exact dependency within ten seconds from before the click; DOM
 * counts retain their five-second assertions and the journey its whole-case bound.
 */
export async function actToItemChatChooser(
  page: Page,
  target: { origin: string; itemId: string; conversationId: string },
  action: () => Promise<unknown>,
) {
  const origin = new URL(target.origin).origin;
  const destinationMatches = () => {
    const destination = new URL(page.url());
    return (
      destination.origin === origin &&
      destination.pathname === `/todos/${encodeURIComponent(target.itemId)}` &&
      destination.searchParams.get('view') === 'Chat' &&
      destination.searchParams.get('chooseChat') === '1'
    );
  };
  const observer = observeFreshResponse(
    page,
    async (response) => {
      const url = new URL(response.url());
      if (
        url.origin !== origin ||
        url.pathname !== `/api/telos/work/items/${encodeURIComponent(target.itemId)}` ||
        response.request().method() !== 'GET'
      )
        return false;
      expect(response.status()).toBe(200);
      expect(await response.finished()).toBeNull();
      const work = TelosWorkViewSchema.parse(await response.json());
      expect(work.itemId).toBe(target.itemId);
      expect(
        work.links.some(
          (link) =>
            link.conversation.namespace === 'mitzo' &&
            link.conversation.conversationId === target.conversationId,
        ),
      ).toBe(true);
      return true;
    },
    destinationMatches,
  );
  await performObservedAction(observer, action, true);
  const destination = new URL(page.url());
  expect(destination.origin).toBe(origin);
  expect(destination.pathname).toBe(`/todos/${encodeURIComponent(target.itemId)}`);
  expect(destination.searchParams.get('view')).toBe('Chat');
  expect(destination.searchParams.get('chooseChat')).toBe('1');
}
async function performObservedAction(
  observer: ReturnType<typeof observeFreshResponse>,
  action: () => Promise<unknown>,
  includeActionInDeadline: boolean,
) {
  const waiting = includeActionInDeadline ? observer.wait() : undefined;
  void waiting?.catch(() => {});
  try {
    await action();
    await (waiting ?? observer.wait());
  } finally {
    observer.close();
  }
}

/** Responsive shells remount source approval and reload its retained materials.
 * Require the fresh exact read within ten seconds before the original DOM checks.
 */
export async function actToSourcePermissionReview(
  page: Page,
  target: {
    origin: string;
    permId: string;
    sessionId: string;
    artifact: { artifactId: string; revision: number; sha256: string };
  },
  action: () => Promise<unknown>,
) {
  const origin = new URL(target.origin).origin;
  const observer = observeFreshResponse(page, async (response) => {
    const url = new URL(response.url());
    if (
      url.origin !== origin ||
      url.pathname !== '/api/telos/work/source/permissions/' + encodeURIComponent(target.permId) ||
      url.searchParams.get('sessionId') !== target.sessionId ||
      response.request().method() !== 'GET'
    )
      return false;
    expect(response.status()).toBe(200);
    expect(await response.finished()).toBeNull();
    const review = TelosSourcePermissionReviewSchema.parse(await response.json());
    expect(review).toMatchObject({ permId: target.permId, sessionId: target.sessionId });
    expect(review.source.conversationId).toBe(target.sessionId);
    expect(review.artifacts).toContainEqual(expect.objectContaining(target.artifact));
    return true;
  });
  await performObservedAction(observer, action, true);
}

/** A fresh role draft may have no valid runtime settings yet. Its actual
 * inventory read proves the new composer mounted before existing five-second
 * setup-region assertions and settings interactions begin. */
export async function actToRoleSetupDraft(
  page: Page,
  origin: string,
  action: () => Promise<unknown>,
) {
  const expectedOrigin = new URL(origin).origin;
  const observer = observeFreshResponse(page, async (response) => {
    const url = new URL(response.url());
    if (
      url.origin !== expectedOrigin ||
      url.pathname !== '/api/chat/runtime/capabilities' ||
      url.searchParams.get('workspaceDefaults') !== '1' ||
      url.searchParams.has('sessionId') ||
      response.request().method() !== 'GET'
    )
      return false;
    expect(response.status()).toBe(200);
    expect(await response.finished()).toBeNull();
    ExplicitLocalInventorySchema.parse(await response.json());
    return true;
  });
  await performObservedAction(observer, action, true);
}

/** Arm before the actual chooser click, then perform the original settings
 * action. Review requires those settings: its unchanged ten-second completion
 * phase begins after configuration, while early exact reviews remain captured.
 * Every original UI interaction retains its own deadline. */
export async function actToReviewedRoleSetup(
  page: Page,
  target: { origin: string; itemId: string; role: string },
  action: () => Promise<unknown>,
  includeActionInDeadline = false,
) {
  const observer = reviewedRoleSetupObserver(page, target);
  await performObservedAction(observer, action, includeActionInDeadline);
}

function reviewedRoleSetupObserver(
  page: Page,
  target: { origin: string; itemId: string; role: string },
) {
  const origin = new URL(target.origin).origin;
  return observeFreshResponse(page, async (response) => {
    const url = new URL(response.url());
    const request = response.request();
    if (
      url.origin !== origin ||
      url.pathname !== '/api/telos/work/roles/review' ||
      request.method() !== 'POST'
    )
      return false;
    const input = request.postDataJSON() as { itemId?: string; role?: string };
    if (input.itemId !== target.itemId || input.role !== target.role) return false;
    expect(response.status()).toBe(200);
    expect(await response.finished()).toBeNull();
    const review = TelosWorkRoleContextReviewSchema.parse(await response.json());
    expect(review.selection.itemId).toBe(target.itemId);
    expect(review.selection.role).toBe(target.role);
    return true;
  });
}

/** Navigate to a seeded role-setup draft and await its fresh exact review.
 * Armed before goto, so an early review is still captured. Loading the dev
 * app's modules gets its own bound; the review keeps its ten seconds after. */
export async function awaitReviewedRoleSetupNavigation(page: Page, destination: string) {
  const url = new URL(destination);
  const itemId = url.searchParams.get('telosRoleItem');
  const role = url.searchParams.get('telosRole');
  if (!itemId || !role) throw Error('Role setup navigation requires an exact item and role');
  const observer = reviewedRoleSetupObserver(page, { origin: url.origin, itemId, role });
  try {
    await page.goto(destination);
    await observer.modulesSettled();
    await observer.wait();
  } finally {
    observer.close();
  }
}

export async function navigateToReviewedRoleSetup(page: Page, destination: string) {
  await awaitReviewedRoleSetupNavigation(page, destination);
  await browserExpect(
    page.getByRole('region', { name: 'Work conversation setup', exact: true }),
  ).toBeVisible();
}
