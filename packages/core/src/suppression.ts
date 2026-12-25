import type { NormalizedLead } from "./lead.ts";
import type { SuppressionKind } from "./stages.ts";

export interface SuppressionKey {
  kind: SuppressionKind;
  /** Already-normalized value (E.164 phone, lowercase email, bare domain, 14-character CNPJ). */
  value: string;
}

export function suppressionKeysFor(
  lead: Pick<NormalizedLead, "email" | "phoneE164" | "domain" | "cnpj">,
): SuppressionKey[] {
  const keys: SuppressionKey[] = [];
  if (lead.email) keys.push({ kind: "email", value: lead.email });
  if (lead.phoneE164) keys.push({ kind: "phone", value: lead.phoneE164 });
  if (lead.domain) keys.push({ kind: "domain", value: lead.domain });
  if (lead.cnpj) keys.push({ kind: "cnpj", value: lead.cnpj });
  return keys;
}

/** SHA-256 of the lowercased value: how the CRM shares its opt-outs (wbzcrm docs/api.md, rule 6). */
export async function crmSuppressionHash(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value.trim().toLowerCase()));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Every hash under which an opt-out of this value may be stored. An opt-out
 * read from the CRM arrives as a plain SHA-256, never the value, so it is
 * stored as the keyed hash of that SHA-256. Always check with this one.
 */
export async function suppressionHashes(key: SuppressionKey, secret: string): Promise<string[]> {
  return Promise.all([
    hashSuppressionKey(key, secret),
    hashSuppressionKey({ kind: key.kind, value: await crmSuppressionHash(key.value) }, secret),
  ]);
}

/**
 * Keyed hash (HMAC-SHA256) of a suppression value. Opt-outs must outlive the
 * deleted lead (LGPD), but a plain SHA-256 of a phone number is trivially
 * reversible by brute force, so the hash is keyed with a server secret.
 * Uses Web Crypto, available in both Node 22 and Workers.
 */
export async function hashSuppressionKey(key: SuppressionKey, secret: string): Promise<string> {
  if (secret.length < 32) throw new Error("SUPPRESSION_SECRET must be at least 32 characters");
  const enc = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, enc.encode(`${key.kind}:${key.value}`));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, "0")).join("");
}
