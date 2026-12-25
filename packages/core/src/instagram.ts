import { z } from "zod";
import type { AppConfig } from "./config.ts";
import type { AuditFacts, Finding } from "./findings.ts";
import { classifyUrl, hostOf, normalizeInstagramHandle, toHttpUrl } from "./normalize.ts";

/**
 * Instagram Graph API, Business Discovery: the only way this app reads
 * Instagram. It answers for public business and creator profiles, by handle.
 */

const MEDIA_READ = 25;
const DAY_MS = 86_400_000;

export function discoveryUrl(version: string, igUserId: string, handle: string): string {
  const safe = normalizeInstagramHandle(handle);
  if (!safe) throw new Error("not an Instagram handle");
  const url = new URL(`https://graph.facebook.com/${version}/${encodeURIComponent(igUserId)}`);
  // Asked for: what the audit uses. No captions, pictures or comments.
  const fields = `username,biography,website,followers_count,media_count,media.limit(${MEDIA_READ}){timestamp}`;
  url.searchParams.set("fields", `business_discovery.username(${safe}){${fields}}`);
  return url.toString();
}

export const discoverySchema = z.object({
  business_discovery: z.object({
    username: z.string(),
    biography: z.string().nullish(),
    website: z.string().nullish(),
    followers_count: z.number().int().nonnegative().nullish(),
    media_count: z.number().int().nonnegative().nullish(),
    media: z.object({ data: z.array(z.object({ timestamp: z.string().nullish() })).default([]) }).nullish(),
  }),
});

export const graphErrorSchema = z.object({
  error: z.object({ code: z.number(), error_subcode: z.number().nullish() }),
});

export interface InstagramProfile {
  handle: string;
  bio: string | null;
  website: string | null;
  followers: number | null;
  mediaCount: number | null;
  lastPostAt: Date | null;
  /** Counted from the latest 25 posts. */
  posts30d: number;
}

export function readProfile(d: z.infer<typeof discoverySchema>, now: Date): InstagramProfile {
  const p = d.business_discovery;
  const posts = (p.media?.data ?? [])
    .map((m) => (m.timestamp ? new Date(m.timestamp) : null))
    .filter((t): t is Date => t != null && !Number.isNaN(t.getTime()))
    .sort((a, b) => b.getTime() - a.getTime());
  return {
    handle: p.username.toLowerCase(),
    bio: p.biography?.trim().slice(0, 500) || null,
    website: toHttpUrl(p.website?.slice(0, 500)),
    followers: p.followers_count ?? null,
    mediaCount: p.media_count ?? null,
    lastPostAt: posts[0] ?? null,
    posts30d: posts.filter((t) => now.getTime() - t.getTime() <= 30 * DAY_MS).length,
  };
}

/** Pages that only list links. A profile that points here has nowhere of its own to send people. */
const LINK_PAGES = [
  "linktr.ee",
  "beacons.ai",
  "linkbio.co",
  "taplink.cc",
  "bio.link",
  "lnk.bio",
  "campsite.bio",
  "milkshake.app",
  "linklist.bio",
  "biolinky.co",
  "carrd.co",
  "bio.site",
];
export function linkPageHost(url: string | null): string | null {
  const host = url ? hostOf(url) : null;
  return host ? (LINK_PAGES.find((h) => host === h || host.endsWith(`.${h}`)) ?? null) : null;
}

/** The company's site as its own profile gives it, or null for a link page, a chat link or nothing. */
export function siteFromProfile(p: Pick<InstagramProfile, "website">): string | null {
  return p.website && !linkPageHost(p.website) && classifyUrl(p.website) === "website" ? p.website : null;
}

export type InstagramFacts = Pick<InstagramProfile, "handle" | "website" | "followers" | "posts30d">;

export const INSTAGRAM_FINDINGS = ["instagram_active_no_site", "instagram_link_page", "instagram_no_link"] as const;

export function instagramFindings(
  p: InstagramFacts,
  auditStatus: AuditFacts["status"],
  cfg: AppConfig["instagram"],
): Finding[] {
  const out: Finding[] = [];
  const active = p.posts30d >= cfg.activePosts30d;
  const at = `@${p.handle}`;
  const posts = p.posts30d >= MEDIA_READ ? `${MEDIA_READ} ou mais posts` : `${p.posts30d} posts`;
  const reach = [p.followers != null && `${p.followers.toLocaleString("pt-BR")} seguidores`, `${posts} em 30 dias`]
    .filter(Boolean)
    .join(", ");
  const evidence = { handle: p.handle, followers: p.followers, posts30d: p.posts30d, website: p.website };
  const linkPage = linkPageHost(p.website);

  if (active && auditStatus !== "ok") {
    out.push({
      code: "instagram_active_no_site",
      severity: "high",
      offer: "website",
      text: `Instagram ativo (${at}: ${reach}), mas ${
        auditStatus === "no_website" ? "sem site próprio para onde levar as pessoas" : "o site não abre"
      }.`,
      evidence,
    });
  }
  if (linkPage) {
    out.push({
      code: "instagram_link_page",
      severity: "medium",
      offer: "website",
      text: `O link do Instagram (${at}) leva a uma página de links (${linkPage}), não a um site da empresa.`,
      evidence,
    });
  } else if (!p.website && active) {
    out.push({
      code: "instagram_no_link",
      severity: "low",
      offer: "website",
      text: `O perfil do Instagram (${at}) não tem link na bio.`,
      evidence,
    });
  }
  return out;
}
