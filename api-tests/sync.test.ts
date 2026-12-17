import assert from "node:assert/strict";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { strictObject, string } from "valibot";
import { loginReader } from "./client.ts";
import { seedLibrary } from "./library.ts";
import { sync } from "./scenario.ts";
import { seedReaderUser } from "./seed.ts";
import { startApiServer } from "./server.ts";

const users = {
  first: { id: "api-test-reader", email: "reader@example.test" },
  second: { id: "api-test-neighbor", email: "neighbor@example.test" },
};

await test("Reader sync preserves each User’s read and starred Items across sessions", async (t) => {
  await using server = await startApiServer();
  const credentials = {
    first: await seedReaderUser(server.db, users.first),
    second: await seedReaderUser(server.db, users.second),
  };
  await seedLibrary(server.db, users.first.id, users.second.id);

  await sync(async (key) => {
    const user = users[key];
    const client = await loginReader(server.url, credentials[key]);
    const identity = await client.json(
      "user-info",
      strictObject({
        userId: string(),
        userName: string(),
        userProfileId: string(),
        userEmail: string(),
      }),
    );
    assert.ok(
      isDeepStrictEqual(identity, {
        userId: user.id,
        userName: user.email,
        userProfileId: user.id,
        userEmail: user.email,
      }),
      `user-info: expected the complete identity for ${user.email} (${user.id})`,
    );
    t.diagnostic(`Authenticated as ${user.email} (${user.id})`);
    return client;
  });
});
