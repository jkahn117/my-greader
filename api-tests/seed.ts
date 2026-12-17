import { createHash, randomBytes } from "node:crypto";

/** Inserts a synthetic User and a hashed API Token into the isolated test DB. */
export async function seedReaderUser(
  db: D1Database,
  user: { id: string; email: string },
) {
  const token = randomBytes(32).toString("hex");
  const hash = createHash("sha256").update(token).digest("hex");
  const createdAt = Date.UTC(2026, 0, 1);
  await db.batch([
    db
      .prepare("INSERT INTO users (id, email, created_at) VALUES (?, ?, ?)")
      .bind(user.id, user.email, createdAt),
    db
      .prepare(
        "INSERT INTO api_tokens (id, user_id, name, token_hash, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .bind(`${user.id}-token`, user.id, "Reader API test", hash, createdAt),
  ]);
  return { email: user.email, token };
}
