import { createHash } from 'node:crypto';

export type PrMonitorCentaurVerdict = 'merge' | 'fix' | 'human_decision';
/** GitHub caps a comment at 65,536 characters; four bytes per character bounds it. */
const MAX_REPORT_BYTES = 262_144;

/** Read-only convergence evidence matching the repository's Centaur publishing
 * format (a PR comment starting with `<!-- centaur:sha:<head> -->`). A
 * report-level finding retains the exact report digest/reference; prose, code
 * blocks and recommendations never become executable instructions. This parser
 * is not a landing gate or an LGTM/merge authorization.
 *
 * Centaur publishes `merge` alongside non-blocking follow-ups ("Found **N**
 * issue(s)."), and `human_decision` when earlier blocking findings remain.
 * Both are ordinary current reports, not malformed ones. Only a clean LGTM
 * (`LGTM — no issues found.` with zero follow-up and deferred counts) is
 * approved: every in-repo merge gate refuses anything else (Dimitri, 5 Dec
 * 2026), so a `merge` verdict with follow-ups is one actionable finding. */
export function parsePrMonitorCentaur(body: string) {
  const marker = /^<!-- centaur:sha:([a-f0-9]{40}) -->\s*## Centaur Review(?:\r?\n|$)/.exec(body);
  if (!marker) return null;
  if (
    Buffer.byteLength(body) > MAX_REPORT_BYTES ||
    [
      '<!-- centaur:sha:',
      '## Centaur Review',
      '### Convergence',
      '**Recommendation:**',
      'New blocking findings:',
      'Unresolved blocking findings:',
    ].some((token) => body.split(token).length !== 2)
  )
    throw Error('incomplete');
  const tail = body.slice(body.indexOf('### Convergence'));
  const recommendation = /^\*\*Recommendation:\*\* `(merge|fix|human_decision)`[^\r\n]*$/m.exec(
    tail,
  )?.[1] as PrMonitorCentaurVerdict | undefined;
  const fresh = /^- New blocking findings: (0|[1-9][0-9]{0,3})[ \t]*\r?$/m.exec(tail)?.[1];
  const unresolved = /^- Unresolved blocking findings: (0|[1-9][0-9]{0,3})[ \t]*\r?$/m.exec(
    tail,
  )?.[1];
  if (!recommendation || fresh === undefined || unresolved === undefined) throw Error('incomplete');
  const blocking = Number(fresh) + Number(unresolved) > 0;
  // A merge verdict with blocking findings contradicts itself.
  if (recommendation === 'merge' && blocking) throw Error('incomplete');
  // Reported issues, including non-blocking follow-ups. The merge rule needs
  // zero ("LGTM — no issues found"); a merge verdict with follow-ups is not
  // clean. Null when the report states no count either way.
  const found = /Found \*\*(0|[1-9][0-9]{0,3})\*\* issue/.exec(body)?.[1];
  const followUps = /^- Non-blocking follow-ups: (0|[1-9][0-9]{0,3})[ \t]*\r?$/m.exec(tail)?.[1];
  const issues =
    found !== undefined
      ? Number(found)
      : /no issues found/i.test(body)
        ? 0
        : followUps !== undefined && !blocking
          ? Number(followUps)
          : null;
  const summary = body.slice(marker[0].length, body.indexOf('### Convergence')).trim();
  const zeroCount = (label: string) =>
    body.split(`${label}:`).length === 2 &&
    new RegExp(`^- ${label}: 0[ \\t]*\\r?$`, 'm').test(tail);
  const clean =
    summary === 'LGTM — no issues found.' &&
    zeroCount('Non-blocking follow-ups') &&
    zeroCount('Repeated/deferred findings');
  const actionable = recommendation !== 'merge' || !clean;
  return {
    headSha: marker[1],
    verdict: recommendation,
    issues,
    state: actionable ? ('changes_requested' as const) : ('approved' as const),
    findings: actionable
      ? [
          {
            id:
              recommendation === 'human_decision'
                ? 'centaur-human-decision'
                : recommendation === 'merge'
                  ? 'centaur-follow-ups'
                  : 'centaur-report',
            revision: createHash('sha256').update(body).digest('hex'),
            blocking: true,
            resolved: false,
          },
        ]
      : [],
  };
}
