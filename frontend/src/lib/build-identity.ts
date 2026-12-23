/**
 * Release identity of this client and the server it talks to.
 *
 * A browser tab or native app keeps running the JavaScript it loaded, while the
 * server is redeployed underneath it. Both sides are identified by the
 * frontend's content-hashed entry chunk: the client by its own entry URL, the
 * server by the X-Mitzo-Build response header. Dependency-free so the entry
 * module can record its identity without loading anything else.
 */
export const CLIENT_BUILD_HEADER = 'X-Mitzo-Build';
const ENTRY = /\/assets\/(index-[A-Za-z0-9_-]+)\.js$/;

let clientBuild: string | null = null;
let serverBuild: string | null = null;

/** Call from the entry module with its own `import.meta.url`. */
export function recordClientBuild(entryUrl: string): void {
  try {
    clientBuild = ENTRY.exec(new URL(entryUrl).pathname)?.[1] ?? null;
  } catch {
    clientBuild = null; // Not a URL: no comparable build identity.
  }
}

export function observeServerBuild(value: string | null): void {
  if (value) serverBuild = value;
}

export function builds(): { client: string | null; server: string | null } {
  return { client: clientBuild, server: serverBuild };
}

/** Both builds are known production builds and differ. */
export function buildSkew(): { client: string; server: string } | null {
  return clientBuild && serverBuild && clientBuild !== serverBuild
    ? { client: clientBuild, server: serverBuild }
    : null;
}

export function resetBuildIdentityForTest(): void {
  clientBuild = null;
  serverBuild = null;
}
