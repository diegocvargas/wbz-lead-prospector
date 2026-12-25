import type { ProfileRow } from "../services/instagram.ts";
import { fmtDate, fmtNumber } from "./layout.tsx";

/** What Meta says about the lead's Instagram, and the form to add or correct the handle. */
export function InstagramCard(p: {
  leadId: string;
  handle: string | null;
  profile: ProfileRow | null;
  enabled: boolean;
  optedOut: boolean;
}) {
  const { profile, handle } = p;
  return (
    <section class="card">
      <h2>Instagram</h2>
      {profile?.status === "ok" ? (
        <dl>
          <dt>Profile</dt>
          <dd>@{profile.handle}</dd>
          <dt>Followers</dt>
          <dd>{fmtNumber(profile.followers) || "n/a"}</dd>
          <dt>Posts</dt>
          <dd>
            {fmtNumber(profile.mediaCount) || "n/a"} ({profile.posts30d >= 25 ? "25+" : profile.posts30d} in the last 30
            days)
          </dd>
          <dt>Last post</dt>
          <dd>{fmtDate(profile.lastPostAt) || "none"}</dd>
          <dt>Link in bio</dt>
          <dd>{profile.website ?? "none"}</dd>
          {profile.bio && (
            <>
              <dt>Bio</dt>
              <dd>{profile.bio}</dd>
            </>
          )}
        </dl>
      ) : (
        <p class="muted">
          {profile
            ? `Instagram has no public business or creator profile @${profile.handle}.`
            : handle
              ? `@${handle}, not read yet.`
              : "No handle on record."}
        </p>
      )}
      {!p.optedOut && (
        <form method="post" action={`/leads/${p.leadId}/instagram`}>
          <label>
            {handle ? "Handle" : "Add the handle"}
            <input name="handle" required maxlength={200} value={handle ?? ""} placeholder="@empresa" />
          </label>
          <button type="submit" class="secondary">
            {p.enabled ? "Save and read" : "Save"}
          </button>
        </form>
      )}
      <p class="small muted">
        {profile && `Read ${fmtDate(profile.fetchedAt)}. `}
        {p.enabled
          ? "Read with Meta's Business Discovery."
          : "Reading is off: INSTAGRAM_ACCESS_TOKEN is not set. The handle is still used for DMs."}
      </p>
    </section>
  );
}
