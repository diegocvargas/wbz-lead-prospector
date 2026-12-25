import type { AppConfig, NotifyEvent } from "@wbz/core";
import { type FlashMessage, Layout } from "./layout.tsx";
import { PageHeader } from "./ui.tsx";

const EVENT_LABEL: Record<NotifyEvent, string> = {
  new_reply: "new replies",
  qualified: "qualified leads",
  call_booked: "booked calls",
  call_changed: "moved or cancelled calls",
  handoff: "handoffs",
  waiting_message: "messages waiting for you",
  problem: "problems",
  daily_digest: "the daily digest",
};

/** Read-only. Secrets are shown only as set / missing, never as values. */
export function SettingsPage(p: {
  config: AppConfig;
  secrets: [name: string, set: boolean, purpose: string][];
  environment: string;
  authMode: string;
  outbound: boolean;
  publicBaseUrl: string | null;
  blockers: Record<"drafting" | "sending" | "bot" | "booking" | "notifications" | "mailbox" | "instagram", string[]>;
  flash?: FlashMessage;
}) {
  const state = (items: string[]) => (items.length ? `off: ${items.join("; ")}` : "on");
  const { notifications } = p.config;
  return (
    <Layout title="Settings" active="/settings" flash={p.flash}>
      <PageHeader title="Settings" />
      <p class="muted">
        Read-only. Tunables come from <code>packages/core/src/config.ts</code>, overridden by the{" "}
        <code>APP_CONFIG</code> env var. Secrets are set with <code>wrangler secret put</code> (or <code>.env</code>{" "}
        locally).
      </p>
      <div class="grid">
        <section class="card">
          <h2>Environment</h2>
          <dl>
            <dt>ENVIRONMENT</dt>
            <dd>{p.environment}</dd>
            <dt>AUTH_MODE</dt>
            <dd>{p.authMode}</dd>
            <dt>OUTBOUND_ENABLED</dt>
            <dd>
              {p.outbound ? "true (messages can leave)" : "false (kill switch: no email or WhatsApp message leaves)"}
            </dd>
            <dt>PUBLIC_BASE_URL</dt>
            <dd>{p.publicBaseUrl ?? "not set"}</dd>
            <dt>Drafting</dt>
            <dd>{state(p.blockers.drafting)}</dd>
            <dt>Email sending</dt>
            <dd>{state(p.blockers.sending)}</dd>
            <dt>Reading replies</dt>
            <dd>{state(p.blockers.mailbox)}</dd>
            <dt>Instagram</dt>
            <dd>{state(p.blockers.instagram)}</dd>
            <dt>WhatsApp bot</dt>
            <dd>{state(p.blockers.bot)}</dd>
            <dt>Booking</dt>
            <dd>{state(p.blockers.booking)}</dd>
          </dl>
        </section>
        <section class="card">
          <h2>Notifications</h2>
          <dl>
            <dt>Channel</dt>
            <dd>{notifications.channel}</dd>
            <dt>State</dt>
            <dd>{state(p.blockers.notifications)}</dd>
            <dt>Daily digest</dt>
            <dd>
              {notifications.events.includes("daily_digest") ? `at ${notifications.digestHour}:00 (São Paulo)` : "off"}
            </dd>
            <dt>You hear about</dt>
            <dd>{notifications.events.map((e) => EVENT_LABEL[e]).join(", ") || "nothing"}</dd>
          </dl>
          <form method="post" action="/settings/test-notification">
            <button type="submit" class="secondary" disabled={p.blockers.notifications.length > 0} data-busy="Sending…">
              Send a test
            </button>
          </form>
        </section>
        <section class="card wide">
          <h2>Secrets</h2>
          <table>
            <tbody>
              {p.secrets.map(([name, set, purpose]) => (
                <tr>
                  <th scope="row">
                    <code>{name}</code>
                  </th>
                  <td>{set ? <span class="badge succeeded">set</span> : <span class="badge dead">missing</span>}</td>
                  <td class="small muted">{purpose}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      </div>
      <h2>Effective config</h2>
      <pre class="config">{JSON.stringify(p.config, null, 2)}</pre>
    </Layout>
  );
}
