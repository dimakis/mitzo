export const BASELINE_FILE: string;
export function normalizeRoute(route: string): string;
export function scanClientBoundary(root: string): string[];
export function routesIn(source: string): string[];
export function readBaseline(root: string): string[];
export function writeBaseline(root: string, bypasses: string[]): void;
export function compareWithBaseline(
  current: string[],
  baseline: string[],
): { added: string[]; removed: string[] };
