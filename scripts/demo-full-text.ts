import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { readBuildOutput } from "@cloudflare/build-output-utils";
import { readD1Migrations } from "@cloudflare/vitest-plugin";
import { Log, LogLevel, Miniflare, Response } from "miniflare";
import {
  FULL_TEXT_FIXTURE_FETCHED,
  FULL_TEXT_FIXTURE_URL,
} from "../src/feed/full-text-fixtures.ts";
import { FULL_TEXT_QUEUE_NAME } from "../src/feed/item-queue-names.ts";

const readerDemo = process.argv.includes("--reader");
const starDemo = process.argv.includes("--star");
const excerpt = "<p>We went for a morning walk by the river.</p>";
const id = createHash("sha256").update(FULL_TEXT_FIXTURE_URL).digest("hex");
const output = await readBuildOutput(process.cwd());
const { config, bundleDir, assetsDir } = output.workers.default;
const { manifest, env } = config;
assert(
  manifest && bundleDir && env && config.assets && assetsDir,
  "Build the Worker before running the demo",
);
assert(env.FULL_TEXT_QUEUE?.type === "queue");
assert.equal(env.FULL_TEXT_QUEUE.name, FULL_TEXT_QUEUE_NAME);
const workflow = config.exports?.FeedPollingWorkflow;
assert(workflow?.type === "workflow");

const modules = Object.fromEntries(
  await Promise.all(
    Object.entries(manifest.modules).map(async ([path, { type }]) => {
      const contents = await readFile(join(bundleDir, path));
      return [
        path,
        {
          type,
          contents:
            type === "wasm" || type === "data" ? contents : contents.toString(),
        },
      ] as const;
    }),
  ),
);

// Wait for the broker's acknowledgement. An unchanged row alone does not prove delivery.
const broker = new EventEmitter();
class DemoLog extends Log {
  override logWithLevel(level: LogLevel, message: string) {
    super.logWithLevel(level, message);
    const status = stripVTControlCharacters(message).match(
      new RegExp(`^QUEUE ${FULL_TEXT_QUEUE_NAME} (\\d+/\\d+)`),
    )?.[1];
    if (status) {
      broker.emit("delivery", status);
    }
  }
}

let fixtureFetches = 0;
let outboundRequests = 0;
const worker = {
  config: {
    name: config.name,
    compatibilityDate: config.compatibilityDate,
    compatibilityFlags: config.compatibilityFlags,
    manifest: {
      mainModule: manifest.mainModule,
      modulesRoot: bundleDir,
      modules,
    },
    env: {
      DB: { type: "d1", id: "full-text-demo" },
      DEV_MODE: { type: "text", value: "true" },
      ANALYTICS_ENABLED: { type: "text", value: "false" },
    },
  },
  dev: {
    outboundService: {
      type: "fetcher",
      handler() {
        outboundRequests++;
        return new Response("Outbound network disabled", { status: 503 });
      },
    },
  },
} as const;

const runtime = new Miniflare({
  host: "127.0.0.1",
  telemetry: { enabled: false },
  log: new DemoLog(LogLevel.INFO),
  handleStructuredLogs({ message, level }) {
    if (message.includes(FULL_TEXT_FIXTURE_FETCHED)) {
      fixtureFetches++;
    }
    if (message.includes("Full-text scheduling failed")) {
      broker.emit("outage");
    } else if (level === "warn" || level === "error") {
      process.stderr.write(message + "\n");
    }
  },
  workers: [
    {
      ...worker,
      config: {
        ...worker.config,
        exports: { FeedPollingWorkflow: workflow },
        ...(readerDemo && {
          assets: {
            ...config.assets,
            directory: assetsDir,
            hasUserWorker: true,
          },
        }),
        triggers: config.triggers?.filter(
          (trigger) =>
            trigger.type === "queue" && trigger.name === FULL_TEXT_QUEUE_NAME,
        ),
        env: { ...worker.config.env, FULL_TEXT_QUEUE: env.FULL_TEXT_QUEUE },
      },
    },
    // Run the same Worker against the same D1 store without a working producer.
    ...(starDemo
      ? [{ ...worker, config: { ...worker.config, name: "outage" } }]
      : []),
  ],
});

try {
  const db = await runtime.getD1Database("DB");
  for (const { queries } of await readD1Migrations("drizzle")) {
    await db.batch(queries.map((query) => db.prepare(query)));
  }
  const now = Date.now();
  await db.batch([
    db
      .prepare(
        "INSERT INTO users (id,email,created_at) VALUES ('dev-user-id','dev@localhost',?)",
      )
      .bind(now),
    db.prepare(
      "INSERT INTO feeds (id,feed_url,title) VALUES ('demo','https://example.org/local-demo.xml','Local demo')",
    ),
    db.prepare(
      "INSERT INTO subscriptions (id,user_id,feed_id) VALUES ('demo','dev-user-id','demo')",
    ),
    db
      .prepare(
        "INSERT INTO items (id,feed_id,title,url,content,fetched_at) VALUES (?,'demo','Notes from a morning walk',?,?,?)",
      )
      .bind(id, FULL_TEXT_FIXTURE_URL, excerpt, now),
    db
      .prepare(
        "INSERT INTO item_state (item_id,user_id,is_starred) VALUES (?,'dev-user-id',1)",
      )
      .bind(id),
  ]);
  if (starDemo) {
    const newId = createHash("sha256").update("second-guid").digest("hex");
    const token = crypto.randomUUID();
    await db.batch([
      db.prepare("UPDATE feeds SET next_poll_at = ?").bind(now + 3_600_000),
      db
        .prepare(
          "INSERT INTO api_tokens (id,user_id,name,token_hash,created_at) VALUES ('demo','dev-user-id','demo',?,?)",
        )
        .bind(createHash("sha256").update(token).digest("hex"), now),
      db
        .prepare(
          "INSERT INTO items (id,feed_id,url,content,fetched_at) VALUES (?,'demo',?,?,?)",
        )
        .bind(newId, FULL_TEXT_FIXTURE_URL, excerpt, now),
    ]);

    /** Exercise token auth, Item State, and deferred scheduling through the built Worker. */
    async function star(workerName: string) {
      const app = await runtime.getWorker(workerName);
      const response = await app.fetch(
        "http://localhost/api/greader.php/reader/api/0/edit-tag",
        {
          method: "POST",
          headers: { Authorization: `GoogleLogin auth=${token}` },
          body: new URLSearchParams({
            i: newId,
            a: "user/-/state/com.google/starred",
          }),
        },
      );
      assert.equal(response.status, 200);
      assert.equal(await response.text(), "OK");
    }

    await Promise.all([
      once(broker, "outage", { signal: AbortSignal.timeout(10_000) }),
      star("outage"),
    ]);
    const jobs = db.prepare(`SELECT st.item_id, f.status, f.attempts
      FROM item_state st LEFT JOIN item_full_text f ON f.item_id = st.item_id
      WHERE st.is_starred = 1 ORDER BY f.status`);
    assert.deepEqual((await jobs.all()).results, [
      { item_id: id, status: null, attempts: null },
      { item_id: newId, status: "pending", attempts: 0 },
    ]);
    assert.equal(fixtureFetches, 0);
    process.stdout.write(
      "Queue outage: edit-tag returned OK. Star saved, job pending. Existing star has no job.\n",
    );

    const deliveries: Array<string> = [];
    broker.on("delivery", (status: string) => {
      deliveries.push(status);
      if (deliveries.length === 2) {
        broker.emit("recovered");
      }
    });
    const [cycle] = await Promise.all([
      runtime.dispatchFetch("http://localhost/app/api/feeds/sync", {
        method: "POST",
      }),
      once(broker, "recovered", { signal: AbortSignal.timeout(10_000) }),
    ]);
    assert.equal(cycle.status, 200);
    assert.deepEqual(deliveries, ["1/1", "1/1"]);
    assert.equal(
      await db.prepare("SELECT outcome FROM cycle_runs").first("outcome"),
      "empty",
    );
    const completed = (await jobs.all()).results;
    assert.equal(completed.length, 2);
    for (const job of completed) {
      assert.equal(job.status, "completed");
      assert.equal(job.attempts, 1);
    }
    process.stdout.write(
      "No Feeds due. Polling recovered both stars. One fetch per Item.\n",
    );

    await star(config.name);
    assert.deepEqual((await jobs.all()).results, completed);
  } else {
    await db
      .prepare("INSERT INTO item_full_text (item_id,created_at) VALUES (?,?)")
      .bind(id, now)
      .run();
    const queue = await runtime.getQueueProducer<string>("FULL_TEXT_QUEUE");

    /** Send an Item ID and wait for successful delivery to the built Worker. */
    async function deliver() {
      const [delivery] = await Promise.all([
        once(broker, "delivery", { signal: AbortSignal.timeout(10_000) }),
        queue.sendBatch([{ body: id }]),
      ]);
      assert.equal(
        delivery[0],
        "1/1",
        "The queue must acknowledge the Item ID",
      );
    }

    /** Read the only Item and count all result rows, including any unexpected duplicates. */
    async function snapshot() {
      return db
        .prepare(`SELECT i.content AS excerpt, f.content AS html,
      f.status, f.attempts, f.content_bytes, f.completed_at, f.diagnostic,
      (SELECT count(*) FROM item_full_text) AS job_count
      FROM items i JOIN item_full_text f ON f.item_id = i.id WHERE i.id = ?`)
        .bind(id)
        .first<{
          excerpt: string;
          html: string | null;
          status: string;
          attempts: number;
          content_bytes: number | null;
          completed_at: number | null;
          diagnostic: string | null;
          job_count: number;
        }>();
    }

    assert.equal((await snapshot())?.status, "pending");
    await deliver();
    const saved = await snapshot();
    assert(saved);
    assert.equal(saved.status, "completed", saved.diagnostic ?? undefined);
    assert.equal(saved.attempts, 1);
    assert.equal(saved.job_count, 1);
    assert.equal(saved.excerpt, excerpt);
    assert(saved.html);
    assert.match(saved.html, /<h2>What we found<\/h2>/);
    assert.match(saved.html, /<em>kingfisher<\/em>/);
    assert.match(
      saved.html,
      /<a href="https:\/\/example\.org\/river-map">the river map<\/a>/,
    );
    assert.equal(saved.content_bytes, Buffer.byteLength(saved.html, "utf8"));
    process.stdout.write(
      `Feed excerpt (unchanged): ${saved.excerpt}\nStored article (${saved.content_bytes} bytes):\n${saved.html}\n`,
    );

    await deliver();
    assert.deepEqual(
      await snapshot(),
      saved,
      "Replay changed the stored result",
    );
  }
  if (readerDemo) {
    // Keep the same isolated database alive for the Reader instead of seeding the developer's D1.
    const fallbackId = createHash("sha256")
      .update("excerpt-only")
      .digest("hex");
    await db.batch([
      db
        .prepare(
          "INSERT INTO items (id,feed_id,title,url,content,fetched_at) VALUES (?,'demo','Excerpt only',?,?,?)",
        )
        .bind(fallbackId, FULL_TEXT_FIXTURE_URL, excerpt, now),
      db
        .prepare(
          "INSERT INTO item_state (item_id,user_id,is_starred) VALUES (?,'dev-user-id',1)",
        )
        .bind(fallbackId),
      db
        .prepare(
          "INSERT INTO item_full_text (item_id,created_at,status,completed_at) VALUES (?,?,'failed',?)",
        )
        .bind(fallbackId, now, now),
    ]);
    process.stdout.write(
      `Open ${new URL("/app/reader", await runtime.ready)} (Ctrl+C to stop)\n`,
    );
    await once(process, "SIGINT");
  }
} finally {
  await runtime.dispose();
}

assert.equal(outboundRequests, 0);
assert.equal(
  fixtureFetches,
  starDemo ? 2 : 1,
  "Replay must not fetch the article again",
);
process.stdout.write(
  starDemo
    ? "Repeated sync: no extra fetch.\n"
    : "Replay acknowledged. One fetch, one attempt, one result row.\n",
);
