// oxlint-disable effecttsgo/node-builtin-import -- Pre-CLI SEA bootstrap runs before Effect starts.
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

export const RUN_CJS_SUBCOMMAND = "__run-cjs";

export function runCjsScript(args: ReadonlyArray<string>): void {
  const [scriptPath, ...scriptArgs] = args;
  if (!scriptPath) {
    process.stderr.write(`${RUN_CJS_SUBCOMMAND} requires a script path.\n`);
    process.exitCode = 1;
    return;
  }
  const resolvedPath = NodePath.resolve(scriptPath);
  process.argv = [process.argv[0] ?? process.execPath, resolvedPath, ...scriptArgs];
  // Loaded via createRequire so require.main is not the target module; broker shims run unconditionally.
  NodeModule.createRequire(resolvedPath)(resolvedPath);
}
