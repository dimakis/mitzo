export const TEST_CONTROL_VARIABLES: readonly string[];
export function isInheritedServiceVariable(name: string): boolean;
export function isolatedEnvironment(
  source: Record<string, string | undefined>,
  directories: { repoPath: string; home: string },
): Record<string, string>;
