import { CHANNELS, type Channel } from "@wbz/core";

/**
 * Opt-out links: no login, no expiry, and they keep working after the lead is
 * deleted, because the token carries the keyed hash that goes into the
 * suppression list (never the address itself).
 *
 * Layout: 16-byte lead id, 1-byte channel, 32-byte suppression hash of the
 * email, 16-byte HMAC over the rest. The key is SUPPRESSION_SECRET (which is
 * never rotated) under its own label, so a tag can't double as another hash.
 */
const LABEL = "optout-link:v1:";
const BODY = 49;
const TAG = 16;

export interface OptOutToken {
  companyId: string;
  channel: Channel;
  /** hex, same format as suppressions.value_hash */
  emailHash: string;
}

async function hmac(secret: string, body: Uint8Array): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const label = enc.encode(LABEL);
  const data = new Uint8Array(label.length + body.length);
  data.set(label);
  data.set(body, label.length);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, data)).slice(0, TAG);
}

const fromHex = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], (h) => Number.parseInt(h, 16));
const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

export async function signOptOutToken(t: OptOutToken, secret: string): Promise<string> {
  const body = new Uint8Array(BODY);
  body.set(fromHex(t.companyId.replaceAll("-", "")), 0);
  body[16] = CHANNELS.indexOf(t.channel);
  body.set(fromHex(t.emailHash), 17);
  const all = new Uint8Array(BODY + TAG);
  all.set(body);
  all.set(await hmac(secret, body), BODY);
  return btoa(String.fromCharCode(...all))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

export async function verifyOptOutToken(token: string, secret: string): Promise<OptOutToken | null> {
  if (!/^[A-Za-z0-9_-]{87}$/.test(token)) return null;
  let raw: Uint8Array;
  try {
    raw = Uint8Array.from(atob(token.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
  if (raw.length !== BODY + TAG) return null;
  const body = raw.slice(0, BODY);
  const expected = await hmac(secret, body);
  let diff = 0;
  for (let i = 0; i < TAG; i++) diff |= (expected[i] as number) ^ (raw[BODY + i] as number);
  if (diff !== 0) return null;
  const channel = CHANNELS[body[16] as number];
  if (!channel) return null;
  const id = toHex(body.slice(0, 16));
  return {
    companyId: `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`,
    channel,
    emailHash: toHex(body.slice(17)),
  };
}
