// Cold-boot milestones of one page load, reported once through client
// diagnostics (iOS investigation, 16 Dec 2026: launch-to-usable time on the
// phone was not measured at all). Times are performance.now(): ms since the
// WebView started loading this page.
import { reportBootMilestones, routeSegment, type BootMilestone } from './client-diagnostics';

const MILESTONES: readonly BootMilestone[] = [
  'js_start',
  'auth',
  'chats',
  'seats',
  'needs_you',
  'usable',
];
/** After `usable`, wait this long for the seat band and Needs you. */
const AFTER_USABLE_MS = 15_000;
/** A boot that never becomes usable (signed out, another screen) still reports. */
const DEADLINE_MS = 60_000;

const marks = new Map<BootMilestone, number>();
let started = false;
let reported = false;
let startPath: string | null = null;
/** Left the first screen or signed in by hand: `usable` would time navigation, not launch. */
let interrupted = false;
let settle: ReturnType<typeof setTimeout> | undefined;
let deadline: ReturnType<typeof setTimeout> | undefined;

function flush(complete: boolean) {
  if (reported) return;
  reported = true;
  clearTimeout(settle);
  clearTimeout(deadline);
  reportBootMilestones({
    milestones: Object.fromEntries(
      MILESTONES.map((name) => [name, marks.get(name) ?? null]),
    ) as Record<BootMilestone, number | null>,
    complete,
    startRoute: routeSegment(startPath ?? ''),
  });
}

/** Call once from the entry module: records `js_start` and arms the deadline. */
export function startBootMilestones(): void {
  if (started) return;
  started = true;
  startPath = globalThis.location?.pathname ?? '';
  markBootMilestone('js_start');
  deadline = setTimeout(() => flush(false), DEADLINE_MS);
}

/** The app is showing `pathname`: leaving the first screen ends the launch measurement. */
export function noteBootRoute(pathname: string): void {
  if (started && !reported && pathname !== startPath) interrupted = true;
}

/** The launch waited on the user (sign-in): `usable` no longer measures launch. */
export function interruptBootMilestones(): void {
  if (started && !reported) interrupted = true;
}

/**
 * First time only; later calls (refreshes, remounts) are ignored. `usable`
 * counts only on the first screen of an uninterrupted launch; otherwise the
 * report goes at its deadline with `complete: false`.
 */
export function markBootMilestone(name: BootMilestone): void {
  if (!started || reported || marks.has(name)) return;
  if (name === 'usable' && interrupted) return;
  marks.set(name, Math.round(performance.now()));
  if (!marks.has('usable')) return;
  if (MILESTONES.every((milestone) => marks.has(milestone))) flush(true);
  else settle ??= setTimeout(() => flush(true), AFTER_USABLE_MS);
}

/** @internal test-only */
export function resetBootMilestonesForTest(): void {
  marks.clear();
  started = false;
  reported = false;
  startPath = null;
  interrupted = false;
  clearTimeout(settle);
  clearTimeout(deadline);
  settle = undefined;
  deadline = undefined;
}
