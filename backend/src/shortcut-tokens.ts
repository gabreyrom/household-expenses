import { hashToken, randomHex } from "./crypto.ts";

// The prefix makes a leaked token easy to recognize and search for.
const TOKEN = /^hhx_[0-9a-f]{64}$/;

export const newShortcutToken = () => `hhx_${randomHex(32)}`;

/** The person this Authorization header belongs to, or null if it is not a current token. */
export async function verifyShortcutToken(db: D1Database, authorization: string): Promise<number | null> {
  const [scheme, token, ...rest] = authorization.split(" ");
  if (scheme?.toLowerCase() !== "bearer" || !token || !TOKEN.test(token) || rest.length > 0) return null;
  return db.prepare("SELECT user_id FROM credentials WHERE shortcut_token_hash = ?")
    .bind(await hashToken(token)).first<number>("user_id");
}
