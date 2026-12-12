// oxlint-disable-next-line effecttsgo/node-builtin-import -- Password hashing must use Node's asynchronous scrypt and constant-time comparison.
import * as NodeCrypto from "node:crypto";

const derive = (password: string, salt: Buffer) =>
  new Promise<Buffer>((resolve, reject) => {
    NodeCrypto.scrypt(password, salt, 32, { N: 16384, r: 8, p: 1 }, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
const dummySalt = Buffer.alloc(16, 0x54);

export async function hashMemberPassword(password: string): Promise<string> {
  const salt = NodeCrypto.randomBytes(16);
  const key = await derive(password, salt);
  return `scrypt$16384$8$1$${salt.toString("base64")}$${key.toString("base64")}`;
}

export async function verifyMemberPassword(
  password: string,
  hash: string | null,
): Promise<boolean> {
  const parts = hash?.split("$");
  const valid = parts?.length === 6 && parts.slice(0, 4).join("$") === "scrypt$16384$8$1";
  const salt = valid ? Buffer.from(parts[4]!, "base64") : dummySalt;
  const expected = valid ? Buffer.from(parts[5]!, "base64") : Buffer.alloc(32);
  const key = await derive(password, salt);
  return (
    expected.length === key.length && NodeCrypto.timingSafeEqual(key, expected) && valid === true
  );
}
