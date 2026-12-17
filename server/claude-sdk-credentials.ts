import type { OrdinaryLocalVertexCustody } from '@mitzo/protocol';
import { VertexAdcCustody } from './ordinary-local-vertex-custody.js';
import { ClaudeSubscriptionCustody } from './claude-subscription-custody.js';
import { AnthropicApiCustody } from './anthropic-api-custody.js';
import { isDeepStrictEqual } from 'node:util';
import { reuseCredentialCheck } from './workspace-check-scope.js';
import { tallyCredentialCheck } from './workspace-check-tally.js';
type Snapshot = OrdinaryLocalVertexCustody['credentialAuthority'];
export async function claudeSdkInferenceEnvironment(
  env: Record<string, string>,
  signal: AbortSignal,
): Promise<Record<string, string>> {
  if (!env.MITZO_ANTHROPIC_API_CUSTODY) return env;
  return (await AnthropicApiCustody.capture(env).inferenceEnvironment(env, signal)) as Record<
    string,
    string
  >;
}
export function captureClaudeSdkCredentials(env: Readonly<NodeJS.ProcessEnv>) {
  return env.MITZO_ANTHROPIC_API_CUSTODY
    ? AnthropicApiCustody.capture(env)
    : env.MITZO_CLAUDE_EXPECTED_EMAIL
      ? ClaudeSubscriptionCustody.capture(env)
      : VertexAdcCustody.capture(env);
}
export function reopenClaudeSdkCredentials(snapshot: Snapshot, env: Readonly<NodeJS.ProcessEnv>) {
  return 'kind' in snapshot && snapshot.kind === 'anthropic-api-key'
    ? AnthropicApiCustody.reopen(snapshot, env)
    : 'kind' in snapshot
      ? ClaudeSubscriptionCustody.reopen(snapshot, env)
      : VertexAdcCustody.reopen(snapshot, env);
}
/** verifyClaudeSdkCredentials for one step of a request. Claude subscription
 * custody runs its synchronous fence on every call and reuses the native
 * sign-in status within the request (reuseCredentialCheck), keyed on the
 * account, custody, environment and the config directory's sign-in stamp.
 * API-key and Vertex custody are never reused. */
export async function verifyClaudeSdkCredentialsInRequest(
  credential: ReturnType<typeof captureClaudeSdkCredentials>,
  env: Readonly<NodeJS.ProcessEnv>,
  accountId: string,
  signal: AbortSignal,
) {
  if (!(credential instanceof ClaudeSubscriptionCustody))
    return verifyClaudeSdkCredentials(credential, env, signal);
  signal.throwIfAborted();
  const identity = {
    accountId,
    credential: credential.snapshot(),
    env,
    signIn: await credential.signInStamp(env),
  };
  const receipt = await reuseCredentialCheck(identity, signal, () =>
    verifyClaudeSdkCredentials(credential, env, signal),
  );
  if (receipt.reused) {
    // A reused result is accepted only if the sign-in did not change while
    // this caller waited, and only while it is still valid once the last
    // asynchronous read below has finished; otherwise verify natively now.
    const unchanged = isDeepStrictEqual(await credential.signInStamp(env), identity.signIn);
    if (!unchanged || !receipt.stillValid())
      await tallyCredentialCheck(() => verifyClaudeSdkCredentials(credential, env, signal));
  }
  credential.assertCurrent(env);
  signal.throwIfAborted();
}
export async function verifyClaudeSdkCredentials(
  credential: ReturnType<typeof captureClaudeSdkCredentials>,
  env: Readonly<NodeJS.ProcessEnv>,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  credential.assertCurrent(env);
  if (credential instanceof ClaudeSubscriptionCustody || credential instanceof AnthropicApiCustody)
    await credential.verify(env, signal);
}
