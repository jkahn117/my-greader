import assert from "node:assert/strict";
import { test } from "node:test";
import { requireCurrentHistory } from "./check-d1-release.ts";

const target = {
  accountId: "0123456789abcdef0123456789abcdef",
  databaseId: "00000000-0000-4000-8000-000000000001",
};
const production = {
  CLOUDFLARE_ACCOUNT_ID: target.accountId,
  CLOUDFLARE_D1_DATABASE_ID: target.databaseId,
  CLOUDFLARE_D1_READ_TOKEN: "fixture-token",
};
const expected = ["0000_initial.sql", "0001_owned_feeds.sql"];

void test("a different database stops the release before any query", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    history(expected),
  );
  const other = {
    ...target,
    databaseId: "00000000-0000-4000-8000-000000000002",
  };
  await assert.rejects(
    requireCurrentHistory(other, production, expected),
    /does not match the production GitHub environment/,
  );
  assert.equal(fetch.mock.callCount(), 0);
});

/** Mirror the D1 API envelope without reaching Cloudflare. */
function history(names: Array<string>) {
  return Response.json({
    success: true,
    errors: [],
    result: [{ success: true, results: names.map((name) => ({ name })) }],
  });
}

void test("a current D1 returns successfully after a read-only query to the target UUID", async (t) => {
  const fetch = t.mock.method(
    globalThis,
    "fetch",
    async (url: string, options: RequestInit) => {
      assert.equal(
        url,
        `https://api.cloudflare.com/client/v4/accounts/${target.accountId}/d1/database/${target.databaseId}/query`,
      );
      assert.equal(options.method, "POST");
      assert.equal(options.redirect, "error");
      assert.deepEqual(JSON.parse(String(options.body)), {
        sql: "SELECT name FROM d1_migrations",
      });
      return history(expected);
    },
  );
  await requireCurrentHistory(target, production, expected);
  assert.equal(fetch.mock.callCount(), 1);
});

void test("pending migrations stop the release and name the files", async (t) => {
  t.mock.method(globalThis, "fetch", async () => history(expected.slice(0, 1)));
  await assert.rejects(requireCurrentHistory(target, production, expected), {
    message: "Pending D1 migrations: 0001_owned_feeds.sql",
  });
});

void test("even a complete history with an unknown filename stops the release", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    history([...expected, "0002_unknown.sql"]),
  );
  await assert.rejects(requireCurrentHistory(target, production, expected), {
    message: 'Unknown applied D1 migrations: "0002_unknown.sql"',
  });
});

void test("an unavailable history is not treated as an empty history", async (t) => {
  t.mock.method(
    globalThis,
    "fetch",
    async () => new Response(null, { status: 403 }),
  );
  await assert.rejects(
    requireCurrentHistory(target, production, expected),
    /Cannot read d1_migrations \(HTTP 403\)/,
  );
});

void test("an HTTP success without a SQL success stops the release", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      success: true,
      errors: [],
      result: [{ success: false, results: expected.map((name) => ({ name })) }],
    }),
  );
  await assert.rejects(
    requireCurrentHistory(target, production, expected),
    /did not return a successful D1 migration history query/,
  );
});
