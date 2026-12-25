import { HTTPException } from "hono/http-exception";
import { crmEnabled, crmOverview, pullCrm, sendToCrm, sweepCrm, testCrm } from "../services/crm.ts";
import { inDemo, type Runtime } from "../services/runtime.ts";
import { CrmPage } from "../views/crm.tsx";
import type { FlashMessage } from "../views/layout.tsx";
import { type App, idParam } from "./shared.ts";

/** The CRM screen and the lead page's "Send to the CRM". */
export function crmRoutes(app: App) {
  const page = async (rt: Runtime, flash: FlashMessage = null) => {
    const { env, config } = rt.settings;
    return (
      <CrmPage
        {...(await crmOverview(rt.db))}
        baseUrl={env.CRM_BASE_URL ?? null}
        demo={inDemo(rt)}
        enabled={crmEnabled(rt)}
        webhook={Boolean(env.CRM_WEBHOOK_SECRET)}
        publicBaseUrl={env.PUBLIC_BASE_URL ?? null}
        config={config.crm}
        flash={flash}
      />
    );
  };

  app.get("/crm", async (c) => c.html(await page(c.var.rt)));

  app.post("/crm/test", async (c) => {
    const r = await testCrm(c.var.rt);
    return c.html(await page(c.var.rt, { kind: r.ok ? "ok" : "error", text: r.text }));
  });

  app.post("/crm/sync", async (c) => {
    const { rt } = c.var;
    if (!crmEnabled(rt)) throw new HTTPException(409, { message: "Set CRM_BASE_URL and CRM_API_TOKEN first." });
    const queued = await sweepCrm(rt);
    const read = await pullCrm(rt, { now: true });
    return c.html(
      await page(
        rt,
        read === "ok"
          ? { kind: "ok", text: `Read the CRM's changes and queued ${queued} update(s) for it.` }
          : { kind: "error", text: "Could not read the CRM. The reason is below." },
      ),
    );
  });

  app.post("/leads/:id/crm", async (c) => {
    const id = idParam(c.req.param("id"));
    const r = await sendToCrm(c.var.rt, id);
    if (!r.ok) throw new HTTPException(r.status, { message: r.error });
    return c.redirect(`/leads/${id}?added=crm`, 303);
  });
}
