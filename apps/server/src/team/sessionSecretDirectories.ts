// oxlint-disable effecttsgo/node-builtin-import -- Validate private broker directory identity before writing or mounting it.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

interface SessionDirectory {
  readonly path: string;
  readonly uid: number | undefined;
  readonly endpoint: string;
  readonly dev: number;
  readonly ino: number;
}

// The sandbox is built before the broker layer. Only the broker registers paths;
// environment values can select a live channel but cannot supply a mount path.
const brokerRoots = new Set<string>();
export function registerBrokerRoot(root: string) {
  brokerRoots.add(root);
}

const directories = new Map<string, SessionDirectory>();

export async function createSessionDirectory(
  root: string,
  endpoint: string,
  token: string,
  uid: number | undefined,
) {
  const hash = NodeCrypto.createHash("sha256").update(token).digest("hex");
  const path = NodePath.join(root, `secrets-${hash}`);
  await NodeFSP.mkdir(path, { mode: 0o700 });
  const stat = await NodeFSP.lstat(path);
  const entry = { path, endpoint, uid, dev: stat.dev, ino: stat.ino };
  if (!(await isPrivateDirectory(entry))) throw new Error("Unsafe session directory");
  directories.set(token, entry);
  return path;
}

async function isPrivateDirectory(entry: SessionDirectory) {
  const stat = await NodeFSP.lstat(entry.path);
  return (
    stat.isDirectory() &&
    stat.dev === entry.dev &&
    stat.ino === entry.ino &&
    (entry.uid === undefined || (stat.uid === entry.uid && (stat.mode & 0o777) === 0o700)) &&
    (await NodeFSP.realpath(entry.path)) === entry.path
  );
}

export async function sessionDirectoryForChannel(endpoint: string, token: string) {
  const entry = directories.get(token);
  if (
    !entry ||
    entry.endpoint !== endpoint ||
    !(await isPrivateDirectory(entry).catch(() => false))
  )
    return null;
  return directories.get(token) === entry ? entry.path : null;
}

export async function removeSessionDirectory(token: string) {
  const entry = directories.get(token);
  directories.delete(token);
  if (entry && (await isPrivateDirectory(entry).catch(() => false))) {
    await NodeFSP.rm(entry.path, { recursive: true, force: true });
  }
}

export function forgetSessionDirectories(root: string) {
  brokerRoots.delete(root);
  for (const [token, entry] of directories) {
    if (NodePath.dirname(entry.path) === root) directories.delete(token);
  }
}

export function overlapsSessionDirectories(path: string) {
  for (const root of brokerRoots) {
    if (path === root || root.startsWith(path + "/") || path.startsWith(root + "/secrets-"))
      return true;
  }
  return false;
}
