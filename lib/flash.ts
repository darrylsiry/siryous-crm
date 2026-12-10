import { randomBytes } from "node:crypto";
import { shared } from "./serverState";

/**
 * A message for the page a server action redirects to ("Deleted Sam Lee, 3
 * interactions…"), shown there as a toast (components/FlashToast.tsx). The
 * URL carries only a random key (?flash=…), so no name lands in the browser
 * history and a crafted link can't make the app announce something that
 * didn't happen. Kept in memory for a minute; the page drops the key from
 * the URL once it has shown the message.
 */
const TTL_MS = 60_000;
const store = shared("flash", () => new Map<string, { message: string; at: number }>());

export function putFlash(message: string): string {
  const now = Date.now();
  for (const [k, v] of store) if (now - v.at > TTL_MS) store.delete(k);
  const key = randomBytes(8).toString("hex");
  store.set(key, { message, at: now });
  return key;
}

/** The message behind a key, while it's fresh; null otherwise. */
export function readFlash(key: string | undefined | null): string | null {
  if (!key) return null;
  const f = store.get(key);
  return f && Date.now() - f.at <= TTL_MS ? f.message : null;
}
