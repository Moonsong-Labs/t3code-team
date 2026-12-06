import { expect, it } from "vite-plus/test";
import { hashMemberPassword, verifyMemberPassword } from "./password.ts";

it("salts scrypt hashes independently and verifies real and missing credentials", async () => {
  const first = await hashMemberPassword("private-password");
  const second = await hashMemberPassword("private-password");
  expect(first).toMatch(/^scrypt\$16384\$8\$1\$/);
  expect(first).not.toContain("private-password");
  expect(first).not.toBe(second);
  expect(await verifyMemberPassword("private-password", first)).toBe(true);
  expect(await verifyMemberPassword("wrong-password", first)).toBe(false);
  expect(await verifyMemberPassword("private-password", null)).toBe(false);
  expect(await verifyMemberPassword("private-password", "broken")).toBe(false);
});
