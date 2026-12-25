import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { Settings } from "../lib/env.ts";
import { verifyOptOutToken } from "../lib/optout-token.ts";
import { windowLimiter } from "../lib/rate-limit.ts";
import { optOutByToken } from "../services/suppression.ts";
import { OPT_OUT_CSS, OPT_OUT_JS, OptOutPage } from "../views/opt-out.tsx";
import type { App, ResolveDeps } from "./shared.ts";

/**
 * Public opt-out pages, the only routes besides /healthz without auth. The
 * token in the link is the whole authorisation: it is signed, names one lead
 * and can do nothing but opt that lead out.
 *
 * - GET shows a button and changes nothing, because mail scanners open links.
 *   opt-out.js presses the button, so for a person the link is one click.
 * - POST opts out. It is also the RFC 8058 one-click target, called by Gmail
 *   and others without cookies or Origin, so there is no CSRF check here.
 */
export function optOutRoutes(app: App, settings: Settings, resolve: ResolveDeps) {
  const { env, config } = settings;
  const brand = config.brand;
  const allow = windowLimiter(30, 60_000);
  const limited = (c: Context) => !allow(c.req.header("CF-Connecting-IP") ?? "local");
  const asset = (type: string) => ({
    "Content-Type": `${type}; charset=utf-8`,
    "Cache-Control": "public, max-age=86400",
  });

  app.get("/o/opt-out.css", (c) => c.body(OPT_OUT_CSS, 200, asset("text/css")));
  app.get("/o/opt-out.js", (c) => c.body(OPT_OUT_JS, 200, asset("text/javascript")));

  app.get("/o/:token", async (c) => {
    if (limited(c)) return c.text("Muitas tentativas. Tente de novo em um minuto.", 429);
    const token = await verifyOptOutToken(c.req.param("token"), env.SUPPRESSION_SECRET);
    if (!token) return c.html(<OptOutPage brand={brand} state="invalid" />, 404);
    return c.html(<OptOutPage brand={brand} state="ask" />);
  });

  app.post("/o/:token", bodyLimit({ maxSize: 4096 }), async (c) => {
    if (limited(c)) return c.text("Muitas tentativas. Tente de novo em um minuto.", 429);
    const token = await verifyOptOutToken(c.req.param("token"), env.SUPPRESSION_SECRET);
    if (!token) return c.html(<OptOutPage brand={brand} state="invalid" />, 404);
    const deps = await resolve(c);
    try {
      await optOutByToken(deps.db, token, env.SUPPRESSION_SECRET);
    } finally {
      await deps.release?.();
    }
    return c.html(<OptOutPage brand={brand} state="done" />);
  });
}
