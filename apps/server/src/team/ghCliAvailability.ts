// oxlint-disable effecttsgo/node-builtin-import -- Host PATH lookup mirrors TeamGitHubBroker's gh wrapper.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

export function findHostGhBinary(input: {
  readonly pathEnv: string;
  readonly platform: NodeJS.Platform;
  readonly excludeDirs?: ReadonlyArray<string> | undefined;
}): string | null {
  if (input.pathEnv.length === 0) return null;
  const isWin = input.platform === "win32";
  const normalizeDir = (dir: string) => {
    const resolved = NodePath.resolve(dir);
    return isWin ? resolved.toLowerCase() : resolved;
  };
  const excluded = new Set((input.excludeDirs ?? []).map(normalizeDir));
  const exeName = isWin ? "gh.exe" : "gh";
  for (const dir of input.pathEnv.split(NodePath.delimiter)) {
    if (!dir) continue;
    const normalized = normalizeDir(dir);
    if (excluded.has(normalized)) continue;
    const candidate = NodePath.join(dir, exeName);
    try {
      if (!NodeFS.statSync(candidate).isFile()) continue;
      NodeFS.accessSync(candidate, NodeFS.constants.X_OK);
      return candidate;
    } catch {
      // Keep scanning PATH entries.
    }
  }
  return null;
}

export const isGhCliInstalled = Effect.fn("TeamGitHub.isGhCliInstalled")(function* (
  excludeDirs?: ReadonlyArray<string>,
) {
  const platform = yield* HostProcess.Platform;
  const env = yield* HostProcess.Environment;
  const brokerEndpoint = env.T3_TEAM_GH_BROKER_ENDPOINT?.trim();
  const brokerExcludeDirs =
    brokerEndpoint && brokerEndpoint.length > 0 && !brokerEndpoint.startsWith("http")
      ? [NodePath.dirname(brokerEndpoint), NodePath.join(NodePath.dirname(brokerEndpoint), "bin")]
      : [];
  return (
    findHostGhBinary({
      platform,
      pathEnv: env.PATH ?? "",
      excludeDirs: [...(excludeDirs ?? []), ...brokerExcludeDirs],
    }) !== null
  );
});
