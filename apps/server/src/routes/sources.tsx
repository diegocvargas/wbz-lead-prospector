import { normalizeCnae, parseCityUf } from "@wbz/core";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { createRun, deleteRun, listRuns } from "../services/cnpj.ts";
import { setInstagramHandle } from "../services/instagram.ts";
import { CnpjPage } from "../views/cnpj.tsx";
import type { FlashMessage } from "../views/layout.tsx";
import { type App, idParam } from "./shared.ts";

/** One item per line, each read by `read`; the ones it can't read are named in the error. */
const lines = <T,>(read: (line: string) => T | null, max: number, what: string) =>
  z.string().transform((text, ctx) => {
    const all = [
      ...new Set(
        text
          .split(/\r?\n|;/)
          .map((l) => l.trim())
          .filter(Boolean),
      ),
    ];
    const bad = all.filter((l) => read(l) == null);
    if (bad.length) ctx.addIssue({ code: "custom", message: `not ${what}: ${bad.slice(0, 5).join("; ")}` });
    if (!all.length || all.length > max) ctx.addIssue({ code: "custom", message: `give 1 to ${max}` });
    return all.flatMap((l) => read(l) ?? []) as T[];
  });

const checkbox = z
  .literal("1")
  .optional()
  .transform((v) => v === "1");

const runForm = z.object({
  niche: z.string().trim().min(2).max(120),
  cnaes: lines(normalizeCnae, 20, "a CNAE code (like 8630-5/04)"),
  cities: lines(parseCityUf, 100, "a city with its UF (like Passo Fundo/RS)"),
  minYears: z.coerce.number().int().min(0).max(50).default(0),
  maxLeads: z.coerce.number().int().min(1).max(5000),
  withContactOnly: checkbox,
  headOfficeOnly: checkbox,
});

/** The CNPJ screen and the lead's Instagram handle. */
export function sourceRoutes(app: App) {
  app.get("/cnpj", async (c) => {
    const flash: FlashMessage =
      c.req.query("done") === "saved"
        ? { kind: "ok", text: "Selection saved. It waits for the next pnpm cnpj:import on your computer." }
        : null;
    return c.html(<CnpjPage runs={await listRuns(c.var.db)} flash={flash} />);
  });

  app.post("/cnpj", async (c) => {
    const form = await c.req.parseBody();
    const values = Object.fromEntries(
      Object.entries(form).filter((e): e is [string, string] => typeof e[1] === "string"),
    );
    const parsed = runForm.safeParse(values);
    if (!parsed.success) {
      const text = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join(". ");
      return c.html(<CnpjPage runs={await listRuns(c.var.db)} values={values} flash={{ kind: "error", text }} />, 422);
    }
    await createRun(c.var.db, parsed.data);
    return c.redirect("/cnpj?done=saved", 303);
  });

  app.post("/cnpj/:id/delete", async (c) => {
    if (!(await deleteRun(c.var.db, idParam(c.req.param("id"))))) return c.notFound();
    return c.redirect("/cnpj", 303);
  });

  app.post("/leads/:id/instagram", async (c) => {
    const id = idParam(c.req.param("id"));
    const { handle } = await c.req.parseBody();
    const r = await setInstagramHandle(c.var.rt, id, typeof handle === "string" ? handle : "");
    if (!r.ok) throw new HTTPException(422, { message: r.error });
    return c.redirect(`/leads/${id}?tab=audit&added=${r.queued ? "instagram" : "handle"}`, 303);
  });
}
