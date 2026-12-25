import { createHash, createHmac } from "node:crypto";
import { hashSuppressionKey } from "@wbz/core";
import {
  companies,
  contacts,
  crmLinks,
  crmSync,
  dedupeCandidates,
  drafts,
  fieldSources,
  jobs,
  messages,
  stageEvents,
  suppressions,
} from "@wbz/db";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.tsx";
import { crmTick, pullCrm, runCrmPush, sendToCrm, sweepCrm } from "../src/services/crm.ts";
import { JOB_HANDLERS } from "../src/services/handlers.ts";
import { runImport } from "../src/services/import.ts";
import { runJob, sweepJobs } from "../src/services/jobs.ts";
import { addSuppression, changeStage, deleteLead, mergeCandidate } from "../src/services/leads.ts";
import { checkContactable, optOutByToken } from "../src/services/suppression.ts";
import { type Call, drain, fakeHttp, json, makeRuntime, testIo } from "./fakes.ts";
import { countRows, deps, SECRET, useTestDb } from "./helpers.ts";

const db = useTestDb();
const ORIGIN = "http://localhost";
const CRM = "https://crm.test";
const HOOK = `whsec_${"k".repeat(40)}`;
const TOKEN = "12|wbzcrm_test-token-0123456789";
const ENV = {
  CRM_BASE_URL: CRM,
  CRM_API_TOKEN: TOKEN,
  CRM_WEBHOOK_SECRET: HOOK,
  PUBLIC_BASE_URL: "https://app.test",
};
const sha = (v: string) => createHash("sha256").update(v).digest("hex");
const refOf = (c: Call) => /\/leads\/([0-9a-f-]{36})/.exec(c.url)?.[1] as string;

const lead = (over: Record<string, unknown> = {}) => ({
  external_ref: "x",
  client_id: 41,
  deal_id: 17,
  stage: "novo",
  prospector_stage: null,
  value_cents: 0,
  currency: "BRL",
  owner: null,
  opted_out: false,
  url: `${CRM}/clients/41`,
  created: true,
  linked_existing: false,
  ignored: false,
  ...over,
});

/** A CRM whose answers each test can replace. */
function fakeCrm() {
  const crm = {
    put: (_: Call): Response | Promise<Response> => json(lead(), 201),
    get: (_: Call): Response => json(lead()),
    optOut: (_: Call): Response => json(lead({ opted_out: true })),
    suppressions: [] as { type: string; hash: string; created_at: string }[],
    deals: [] as Record<string, unknown>[],
    anonymized: [] as { external_ref: string; anonymized_at: string }[],
    down: false,
  };
  const { http, calls } = fakeHttp([
    [
      `${CRM}/api/v1/`,
      (c) => {
        if (crm.down) return json({ status: 503 }, 503);
        if (c.headers.authorization !== `Bearer ${TOKEN}`) return json({ status: 401 }, 401);
        if (c.url.endsWith("/opt-out")) return crm.optOut(c);
        if (c.method === "PUT") return crm.put(c);
        if (c.url.includes("/suppressions?")) return json({ data: crm.suppressions, next_cursor: null });
        if (c.url.endsWith("/suppressions")) return json({ accepted: 1, clients_opted_out: 0, contacts_removed: 0 });
        if (c.url.includes("/anonymizations?")) return json({ data: crm.anonymized, next_cursor: null });
        if (c.url.includes("/deals?")) return json({ data: crm.deals, next_cursor: null });
        if (c.url.endsWith("/token")) {
          return json({ name: "P", abilities: ["leads:read"], expires_at: null, company: { name: "Webcraftz" } });
        }
        return crm.get(c);
      },
    ],
  ]);
  return { crm, http, calls };
}

function setup(env: Record<string, string> = ENV) {
  const { crm, http, calls } = fakeCrm();
  const { rt, queue } = makeRuntime(db, http, env);
  const app = createApp(rt.settings, async () => ({ db, settings: rt.settings, queue }), testIo(http));
  const auth = { Authorization: `Basic ${btoa("diego:correct-horse-battery")}` };
  return {
    crm,
    calls,
    rt,
    queue,
    app,
    get: (path: string) => app.request(ORIGIN + path, { headers: auth }),
    post: (path: string) => app.request(ORIGIN + path, { method: "POST", headers: { ...auth, Origin: ORIGIN } }),
    sync: async () => {
      await sweepCrm(rt);
      await drain(rt, queue);
    },
    hook: (event: unknown, opts: { secret?: string; at?: number } = {}) => {
      const body = typeof event === "string" ? event : JSON.stringify(event);
      const t = Math.floor(Date.now() / 1000) + (opts.at ?? 0);
      const v1 = createHmac("sha256", opts.secret ?? HOOK)
        .update(`${t}.${body}`)
        .digest("hex");
      return app.request(`${ORIGIN}/webhooks/crm`, {
        method: "POST",
        body,
        headers: { "Content-Type": "application/json", "X-Wbz-Signature": `t=${t},v1=${v1}` },
      });
    },
  };
}

/** Through the import, so every value has its source. */
async function addLead(over: Record<string, string> = {}, stage: (typeof companies.$inferSelect)["stage"] = "replied") {
  const row = {
    company: "Clínica Sorriso",
    city: "Chapecó",
    website: "https://sorriso.test",
    email: "contato@sorriso.test",
    phone: "(54) 99999-0000",
    name: "Ana",
    ...over,
  };
  const r = await runImport(
    db,
    deps,
    { source: "manual_form", content: JSON.stringify(row), rows: [row] },
    { dryRun: false },
  );
  const id = r.rows[0]?.companyId as string;
  await db.update(companies).set({ stage }).where(eq(companies.id, id));
  return id;
}
const company = async (id: string) => (await db.select().from(companies).where(eq(companies.id, id)))[0];
const link = async (id: string) => (await db.select().from(crmLinks).where(eq(crmLinks.externalRef, id)))[0];
const moved = (ref: string, over: Record<string, unknown> = {}) => ({
  id: crypto.randomUUID(),
  type: "deal.stage_changed",
  created_at: "2026-12-04T13:00:00+00:00",
  data: {
    external_ref: ref,
    client_id: 41,
    deal_id: 17,
    stage_from: "qualificado",
    stage_to: "proposta",
    prospector_stage: "proposal_sent",
    value_cents: 450000,
    currency: "BRL",
    lost_reason: null,
    changed_at: "2026-12-04T13:00:00+00:00",
    ...over,
  },
});
const event = (type: string, ref: string) => ({ id: crypto.randomUUID(), type, data: { external_ref: ref } });

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("sending leads", () => {
  it("sends a lead that replied, once per change", async () => {
    const s = setup();
    const id = await addLead();
    const quiet = await addLead({ company: "Outra", website: "", email: "", phone: "", name: "" }, "contacted");
    await s.sync();
    await s.sync();
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]).toMatchObject({ method: "PUT", url: `${CRM}/api/v1/leads/${id}` });
    expect(JSON.parse(s.calls[0]?.body as string)).toMatchObject({
      stage: "replied",
      company: { name: "Clínica Sorriso", domain: "sorriso.test", phone_e164: "+5554999990000" },
      contacts: [{ name: "Ana" }],
      prospector_url: `https://app.test/leads/${id}`,
    });
    expect(await link(id)).toMatchObject({ status: "synced", clientId: 41, dealId: 17, url: `${CRM}/clients/41` });
    expect(await link(quiet)).toBeUndefined();

    await changeStage(db, id, "qualified", null, SECRET);
    await s.sync();
    expect(s.calls).toHaveLength(2);
    expect(JSON.parse(s.calls[1]?.body as string).stage).toBe("qualified");

    await db
      .update(contacts)
      .set({ role: "Sócia", updatedAt: new Date(Date.now() + 1000) })
      .where(eq(contacts.companyId, id));
    await s.sync();
    expect(s.calls).toHaveLength(3);
  });

  it("does nothing while the CRM is not configured", async () => {
    const s = setup({});
    await addLead();
    await crmTick(s.rt);
    expect(s.calls).toHaveLength(0);
    expect(await countRows(db, "jobs")).toBe(0);
    expect((await s.hook({})).status).toBe(401); // no such public route, so auth answers
  });

  it("sends an earlier lead only by hand, and never a branch or an opted-out one", async () => {
    const s = setup();
    const id = await addLead({}, "scored");
    await s.sync();
    expect(s.calls).toHaveLength(0);
    expect((await s.post(`/leads/${id}/crm`)).status).toBe(303);
    await drain(s.rt, s.queue);
    expect(s.calls).toHaveLength(1);

    const branch = await addLead({ company: "Filial", website: "", email: "", phone: "", name: "" });
    await db.update(companies).set({ groupId: id }).where(eq(companies.id, branch));
    await s.sync();
    expect(await link(branch)).toBeUndefined();
    expect(await sendToCrm(s.rt, branch)).toMatchObject({ ok: false, status: 409 });

    await changeStage(db, id, "opted_out", null, SECRET);
    expect(await sendToCrm(s.rt, id)).toMatchObject({ ok: false, status: 409 });
  });

  it("keeps a possible duplicate for review", async () => {
    const s = setup();
    s.crm.put = () => json({ status: 409, candidates: [{ client_id: 7, name: "Sorriso", external_ref: null }] }, 409);
    const id = await addLead();
    await s.sync();
    expect(await link(id)).toMatchObject({ status: "conflict", conflictClientIds: [7] });
    const html = await (await s.get("/crm")).text();
    expect(html).toContain("Clínica Sorriso");
    expect(html).toContain(`${CRM}/clients/7`);
  });

  it("records a refusal by field name, and retries an outage", async () => {
    const s = setup();
    s.crm.put = () => json({ errors: { "company.email": ["contato@sorriso.test is bad"] } }, 422);
    const id = await addLead();
    await s.sync();
    const refused = await link(id);
    expect(refused).toMatchObject({ status: "rejected" });
    expect(refused?.lastError).toContain("company.email");
    expect(refused?.lastError).not.toContain("contato@sorriso.test");

    s.crm.down = true;
    await changeStage(db, id, "qualified", null, SECRET);
    await sweepCrm(s.rt);
    const [sent] = s.queue.take();
    expect(await runJob(s.rt, sent?.jobId as string, JOB_HANDLERS)).toBe("failed");
    s.crm.down = false;
    s.crm.put = () => json(lead());
    await db.update(jobs).set({ runAfter: new Date(0) });
    expect(await runJob(s.rt, sent?.jobId as string, JOB_HANDLERS)).toBe("succeeded");
    expect(await link(id)).toMatchObject({ status: "synced", lastError: null });
  });

  it("never stores a link to another host", async () => {
    const s = setup();
    s.crm.put = () => json(lead({ url: "https://evil.test/clients/41" }));
    const id = await addLead();
    await s.sync();
    expect((await link(id))?.url).toBeNull();
  });

  it("starts from the deal's stage when the CRM already had the client", async () => {
    const s = setup();
    s.crm.put = () => json(lead({ linked_existing: true, stage: "ganho", prospector_stage: "won" }));
    const id = await addLead();
    await s.sync();
    expect((await company(id))?.stage).toBe("won");
  });

  it("opts the lead out when the CRM says its client had opted out", async () => {
    const s = setup();
    s.crm.put = () => json(lead({ ignored: true, opted_out: true, client_id: null, url: null, stage: null }));
    const id = await addLead();
    await s.sync();
    await s.sync();
    expect((await company(id))?.stage).toBe("opted_out");
    expect(s.calls).toHaveLength(1);
  });
});

describe("opt-outs to the CRM", () => {
  it("tells the CRM, but only about leads it has", async () => {
    const s = setup();
    const id = await addLead();
    const other = await addLead(
      { company: "Outra", website: "", email: "o@outra.test", phone: "", name: "" },
      "scored",
    );
    await s.sync();
    await changeStage(db, id, "opted_out", null, SECRET);
    await changeStage(db, other, "opted_out", null, SECRET);
    await s.sync();
    await s.sync();
    expect(s.calls.map((c) => c.url.replace(`${CRM}/api/v1`, ""))).toEqual([`/leads/${id}`, `/leads/${id}/opt-out`]);
    expect((await link(id))?.optedOutAt).not.toBeNull();
  });

  it("still tells it after the lead was deleted here", async () => {
    const s = setup();
    const id = await addLead();
    await s.sync();
    await deleteLead(db, id, { suppress: true, secret: SECRET });
    await sweepJobs(s.rt);
    await drain(s.rt, s.queue);
    expect(s.calls.at(-1)?.url).toBe(`${CRM}/api/v1/leads/${id}/opt-out`);
  });

  it("tells it when an old opt-out link is clicked after the lead was merged or deleted", async () => {
    const s = setup();
    const hash = (value: string) => hashSuppressionKey({ kind: "email", value }, SECRET);
    const keep = await addLead({ company: "Zeta", website: "", email: "a@a.test", phone: "", name: "" }, "scored");
    const drop = await addLead();
    await s.sync();
    const [draft] = await db
      .insert(drafts)
      .values({
        companyId: drop,
        generationId: crypto.randomUUID(),
        channel: "email",
        variant: "A",
        body: "x",
        refCode: "BBBB",
      })
      .returning();
    await db.insert(messages).values({
      companyId: drop,
      draftId: draft?.id as string,
      channel: "email",
      recipient: "contato@sorriso.test",
      body: "x",
      status: "sent",
    });
    const [cand] = await db
      .insert(dedupeCandidates)
      .values({ companyA: keep, companyB: drop, rule: "fuzzy_name_city" })
      .returning();
    await mergeCandidate(db, cand?.id as string, SECRET);
    const token = { companyId: drop, channel: "email" as const, emailHash: await hash("contato@sorriso.test") };
    await optOutByToken(db, token, SECRET);
    expect((await company(keep))?.stage).toBe("opted_out");
    await sweepJobs(s.rt);
    await s.sync();
    expect(s.calls.at(-1)?.url).toContain(`${drop}/opt-out`);

    const gone = await addLead({ company: "Outra", website: "", email: "o@outra.test", phone: "", name: "" });
    await s.sync();
    await deleteLead(db, gone, { suppress: false, secret: SECRET });
    await optOutByToken(db, { ...token, companyId: gone, emailHash: await hash("o@outra.test") }, SECRET);
    await sweepJobs(s.rt);
    await drain(s.rt, s.queue);
    expect(s.calls.at(-1)?.url).toContain(`${gone}/opt-out`);
  });

  it("asks for a manual opt-out when the CRM only has a possible duplicate", async () => {
    const s = setup();
    s.crm.put = () => json({ candidates: [{ client_id: 7 }] }, 409);
    s.crm.optOut = () => json({ status: 404 }, 404);
    const id = await addLead();
    await s.sync();
    await changeStage(db, id, "opted_out", null, SECRET);
    await s.sync();
    expect((await link(id))?.optedOutAt).toBeNull();
    expect(await (await s.get("/crm")).text()).toContain("record it there");
  });

  it("repeats an opt-out that arrived while the lead was being sent", async () => {
    const s = setup();
    const id = await addLead();
    s.crm.put = async () => {
      await changeStage(db, id, "opted_out", null, SECRET);
      return json(lead(), 201);
    };
    await s.sync();
    expect(s.calls.map((c) => c.method)).toEqual(["PUT", "POST"]);
    expect(refOf(s.calls[1] as Call)).toBe(id);
    // A retried push finds the lead opted out, and says so again instead of finishing in silence.
    await runCrmPush(s.rt, { externalRef: id });
    expect(s.calls.at(-1)?.url).toContain("/opt-out");
  });
});

describe("opt-outs sent as hashes", () => {
  const sent = (calls: Call[]) =>
    calls.filter((c) => c.url.endsWith("/suppressions")).map((c) => JSON.parse(c.body as string));

  it("sends every value of a lead the CRM never had, then forgets the hashes", async () => {
    const s = setup();
    const id = await addLead({}, "scored");
    await changeStage(db, id, "opted_out", null, SECRET);
    s.crm.down = true;
    await sweepJobs(s.rt);
    const [first] = s.queue.take();
    expect(await runJob(s.rt, first?.jobId as string, JOB_HANDLERS)).toBe("failed");
    s.crm.down = false;
    s.calls.length = 0;
    await db.update(jobs).set({ runAfter: new Date(0) });
    await sweepJobs(s.rt);
    await drain(s.rt, s.queue);
    const [body, ...rest] = sent(s.calls);
    expect(rest).toHaveLength(0);
    expect(Math.abs(Date.parse(body.opted_out_at) - Date.now())).toBeLessThan(60_000);
    expect(body.identifiers).toHaveLength(3);
    expect(body.identifiers).toEqual(
      expect.arrayContaining([
        { type: "email", hash: sha("contato@sorriso.test") },
        { type: "phone", hash: sha("+5554999990000") },
        { type: "domain", hash: sha("sorriso.test") },
      ]),
    );
    expect((await db.select().from(jobs))[0]).toMatchObject({ status: "succeeded", payload: {} });
  });

  it("sends opt-outs added by hand and those of deleted leads", async () => {
    const s = setup();
    await addSuppression(db, { kind: "cnpj", value: "11.222.333/0001-81", reason: "asked" }, SECRET);
    const id = await addLead({ website: "", phone: "" }, "scored");
    await deleteLead(db, id, { suppress: true, secret: SECRET });
    await sweepJobs(s.rt);
    await drain(s.rt, s.queue);
    expect(sent(s.calls).flatMap((b) => b.identifiers)).toEqual(
      expect.arrayContaining([
        { type: "tax_id", hash: sha("11222333000181") },
        { type: "email", hash: sha("contato@sorriso.test") },
      ]),
    );
  });

  it("does not send back what came from the CRM", async () => {
    const s = setup();
    const a = await addLead();
    const b = await addLead({ company: "Outra", website: "", email: "o@outra.test", phone: "", name: "" });
    const c = await addLead({ company: "Mais", website: "", email: "m@mais.test", phone: "", name: "" }, "scored");
    await s.sync();
    await s.hook(event("client.opted_out", a));
    await s.hook(event("client.anonymized", b));
    s.crm.suppressions = [{ type: "email", hash: sha("m@mais.test"), created_at: "2026-12-20T10:00:00+00:00" }];
    await pullCrm(s.rt);
    expect((await company(c))?.stage).toBe("opted_out");
    await sweepJobs(s.rt);
    await drain(s.rt, s.queue);
    expect(sent(s.calls)).toHaveLength(0);
  });

  it("keeps no hashes when there is no CRM", async () => {
    const s = setup({});
    await addSuppression(db, { kind: "email", value: "x@y.test", reason: "asked" }, SECRET);
    await sweepJobs(s.rt);
    await drain(s.rt, s.queue);
    expect(s.calls).toHaveLength(0);
    expect((await db.select().from(jobs))[0]).toMatchObject({ status: "succeeded", payload: {} });
  });
});

describe("POST /webhooks/crm", () => {
  it("refuses a bad signature, an old one and a bad body, before touching data", async () => {
    const s = setup();
    const id = await addLead();
    await s.sync();
    expect((await s.hook(moved(id), { secret: "x".repeat(40) })).status).toBe(401);
    expect((await s.hook(moved(id), { at: -400 })).status).toBe(401);
    expect((await s.app.request(`${ORIGIN}/webhooks/crm`, { method: "POST", body: "{}" })).status).toBe(401);
    expect((await s.hook("not json")).status).toBe(400);
    expect((await s.hook(moved("nope"))).status).toBe(422);
    expect((await s.hook(moved(id, { prospector_stage: "opted_out" }))).status).toBe(422);
    expect((await s.hook("x".repeat(20_000))).status).toBe(413);
    expect((await company(id))?.stage).toBe("replied");
  });

  it("moves the lead once, stops outreach, and ignores late news", async () => {
    const s = setup();
    const id = await addLead();
    await s.sync();
    await db.insert(drafts).values({
      companyId: id,
      generationId: crypto.randomUUID(),
      channel: "email",
      variant: "A",
      body: "x",
      refCode: "AAAA",
    });
    expect(await (await s.hook(moved(id))).json()).toEqual({ applied: true });
    expect(await (await s.hook(moved(id))).json()).toEqual({ applied: false });
    const late = { stage_to: "qualificado", prospector_stage: "qualified", changed_at: "2026-12-04T12:00:00+00:00" };
    await s.hook(moved(id, late));
    expect((await company(id))?.stage).toBe("proposal_sent");
    expect(await link(id)).toMatchObject({ crmStage: "proposta", valueCents: 450000 });
    expect((await db.select().from(drafts))[0]?.status).toBe("superseded");
    const events = await db.select().from(stageEvents).where(eq(stageEvents.toStage, "proposal_sent"));
    expect(events).toHaveLength(1);
    expect(events[0]?.actor).toBe("system");
  });

  it("accepts unknown leads and events without doing anything", async () => {
    const s = setup();
    expect(await (await s.hook(moved(crypto.randomUUID()))).json()).toEqual({ applied: false });
    const res = await s.hook({ type: "invoice.paid", data: {} });
    expect([res.status, await res.json()]).toEqual([200, { applied: false }]);
  });

  it("client.opted_out covers the group and is permanent", async () => {
    const s = setup();
    const id = await addLead();
    const branch = await addLead({ company: "Filial", website: "", email: "b@filial.test", phone: "", name: "" });
    await db.update(companies).set({ groupId: id }).where(eq(companies.id, branch));
    await s.sync();
    await s.hook(event("client.opted_out", id));
    await s.hook(moved(id));
    expect((await company(id))?.stage).toBe("opted_out");
    expect((await company(branch))?.stage).toBe("opted_out");
    await s.sync();
    expect(s.calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it("client.anonymized erases the lead and keeps the block", async () => {
    const s = setup();
    const id = await addLead();
    await s.sync();
    expect(await (await s.hook(event("client.anonymized", id))).json()).toEqual({ applied: true });
    expect(await company(id)).toBeUndefined();
    expect(await countRows(db, "contacts")).toBe(0);
    expect(await addLead()).toBeNull();
    expect((await s.hook(event("client.anonymized", id))).status).toBe(200);
  });
});

describe("reading the CRM", () => {
  const optOut = (type: string, value: string) => ({
    type,
    hash: sha(value),
    created_at: "2026-12-20T10:00:00+00:00",
  });

  it("honours opt-outs of clients the Prospector never sent", async () => {
    const s = setup();
    const byPhone = await addLead({}, "scored");
    const byContact = await addLead(
      { company: "Outra", website: "", email: "", phone: "(49) 3322-1100", name: "Bia" },
      "scored",
    );
    await db.update(contacts).set({ email: "bia@outra.test" }).where(eq(contacts.companyId, byContact));
    const kept = await addLead({ company: "Terceira", website: "", email: "x@y.test", phone: "", name: "" }, "scored");
    s.crm.suppressions = [
      optOut("phone", "+5554999990000"),
      optOut("email", "bia@outra.test"),
      optOut("domain", "nova.test"),
      optOut("fax", "123"),
    ];
    expect(await pullCrm(s.rt)).toBe("ok");
    expect((await company(byPhone))?.stage).toBe("opted_out");
    expect((await company(byContact))?.stage).toBe("opted_out");
    expect((await company(kept))?.stage).toBe("scored");

    // Never imported later, and never written to if the value shows up on a lead we have.
    expect(await addLead({ company: "Nova", website: "https://nova.test", email: "", phone: "", name: "" })).toBeNull();
    await db.update(companies).set({ domain: "nova.test" }).where(eq(companies.id, kept));
    const now = (await company(kept)) as typeof companies.$inferSelect;
    expect(await checkContactable(db, now, SECRET)).toMatchObject({ ok: false });

    const stored = (await db.select().from(suppressions)).map((r) => r.valueHash);
    expect(stored).not.toContain(sha("+5554999990000"));
    const n = stored.length;
    expect(await pullCrm(s.rt, { now: true })).toBe("ok");
    expect(await countRows(db, "suppressions")).toBe(n);
  });

  it("erases a lead whose anonymization webhook was lost", async () => {
    const s = setup();
    const id = await addLead();
    await s.sync();
    const at = "2026-12-20T10:00:00+00:00";
    s.crm.anonymized = [
      { external_ref: crypto.randomUUID(), anonymized_at: at },
      { external_ref: id, anonymized_at: at },
    ];
    expect(await pullCrm(s.rt)).toBe("ok");
    expect(await company(id)).toBeUndefined();
    expect(await addLead()).toBeNull();
    expect(s.calls.at(-1)?.url).not.toContain("since=");
    expect(await pullCrm(s.rt, { now: true })).toBe("ok");
    const since = new URL(s.calls.at(-1)?.url as string).searchParams.get("since") as string;
    expect(Date.now() - Date.parse(since)).toBeGreaterThan(24 * 3_600_000);
  });

  it("runs at most once per interval, continues where it stopped, and records a failure", async () => {
    const s = setup();
    s.crm.suppressions = [optOut("domain", "a.test")];
    expect(await pullCrm(s.rt)).toBe("ok");
    expect(await pullCrm(s.rt)).toBe("skipped");
    s.crm.down = true;
    s.calls.length = 0;
    expect(await pullCrm(s.rt, { now: true })).toBe("failed");
    expect(s.calls[0]?.url).toContain(`since=${encodeURIComponent("2026-12-20T09:55:00.000Z")}`);
    const [state] = await db.select().from(crmSync);
    expect(state?.lastError).toContain("503");
    expect(state?.succeededAt).not.toBeNull();
  });

  it("catches a stage or an opt-out whose webhook was lost, without undoing a later change here", async () => {
    const s = setup();
    const id = await addLead();
    await s.sync();
    const deal = (over: Record<string, unknown>) => ({
      ...moved(id).data,
      stage: "proposta",
      closed_at: null,
      stage_changed_at: "2026-12-04T13:00:00+00:00",
      updated_at: "2026-12-04T13:00:00+00:00",
      ...over,
    });
    s.crm.deals = [deal({}), deal({ external_ref: null }), deal({ external_ref: crypto.randomUUID() })];
    await pullCrm(s.rt);
    expect((await company(id))?.stage).toBe("proposal_sent");
    await changeStage(db, id, "won", null, SECRET);
    await pullCrm(s.rt, { now: true });
    expect((await company(id))?.stage).toBe("won");

    s.crm.deals = [deal({ stage: "perdido", prospector_stage: "lost", stage_changed_at: "2026-12-05T13:00:00+00:00" })];
    // The webhook moved the deal, but the opt-out's was lost.
    await s.hook(moved(id, { stage_to: "perdido", prospector_stage: "lost", changed_at: "2026-12-05T13:00:00+00:00" }));
    expect((await company(id))?.stage).toBe("lost");
    s.crm.get = () => json(lead({ stage: "perdido", prospector_stage: "lost", opted_out: true }));
    await pullCrm(s.rt, { now: true });
    expect((await company(id))?.stage).toBe("opted_out");
  });
});

describe("merging and screens", () => {
  it("a merged duplicate keeps its CRM reference", async () => {
    const s = setup();
    const keep = await addLead({ company: "Sorriso A", website: "", email: "", phone: "", name: "" }, "scored");
    const drop = await addLead();
    await s.sync();
    const [cand] = await db
      .insert(dedupeCandidates)
      .values({ companyA: keep, companyB: drop, rule: "fuzzy_name_city" })
      .onConflictDoUpdate({
        target: [dedupeCandidates.companyA, dedupeCandidates.companyB],
        set: { status: "pending" },
      })
      .returning();
    await mergeCandidate(db, cand?.id as string, SECRET);
    await s.sync();
    expect(refOf(s.calls.at(-1) as Call)).toBe(drop);
    expect(await countRows(db, "crm_links")).toBe(1);
    await s.hook(moved(drop));
    expect((await company(keep))?.stage).toBe("proposal_sent");
  });

  it("the CRM screen and the lead card render in every state", async () => {
    const off = setup({});
    expect(await (await off.get("/crm")).text()).toContain("CRM_BASE_URL and CRM_API_TOKEN are not set");
    expect((await off.post("/crm/sync")).status).toBe(409);
    const s = setup();
    const id = await addLead();
    expect(await (await s.get(`/leads/${id}`)).text()).toContain("Send to the CRM");
    await s.sync();
    const page = await (await s.get(`/leads/${id}`)).text();
    expect(page).toContain("Open in the CRM");
    expect(page).toContain("Its own copy is only");
    expect(await (await s.post("/crm/sync")).text()).toContain("Read the CRM");
    const test = await (await s.post("/crm/test")).text();
    expect(test).toContain("lacks: leads:write, deals:read");
    expect(test).not.toContain(TOKEN);
    const settings = await (await s.get("/settings")).text();
    expect(settings).toContain("CRM_WEBHOOK_SECRET");
    expect(settings).not.toContain(HOOK);
    const exported = await (await s.get(`/leads/${id}/export`)).json();
    expect((exported as { crm: unknown[] }).crm).toHaveLength(1);
    expect((await db.select().from(fieldSources)).length).toBeGreaterThan(0);
  });
});
