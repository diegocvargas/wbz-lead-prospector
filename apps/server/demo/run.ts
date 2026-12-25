/**
 * The Prospector and the CRM working together, from the audit to the sale and
 * the opt-out, with invented data. `pnpm demo:crm` checks every step;
 * `--video <file.mp4>` also films it. How to run it: README, "Demo with the CRM".
 */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { companies, crmLinks, drafts, suppressions } from "@wbz/db";
import { and, eq } from "drizzle-orm";
import { LEAVER, STAR } from "./leads.ts";
import { isLocal, startProspector } from "./prospector.ts";
import { cardPage, chatPage, mailPage } from "./screens.ts";
import { Stage } from "./stage.ts";

const { values: args } = parseArgs({
  // `pnpm demo:crm -- --video x` also works.
  args: process.argv.slice(2).filter((a) => a !== "--"),
  options: {
    crm: { type: "string", default: "http://localhost:8080" },
    port: { type: "string", default: "8790" },
    video: { type: "string" },
    headed: { type: "boolean", default: false },
  },
});
const envFile = fileURLToPath(new URL("../../../.env", import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);

/** The accounts of the CRM's own seed. They only exist in a local copy. */
const CRM_USER = { email: "admin@wbzcrm.test", password: "password" };
const VALUE = "6.800,00";

async function until<T>(what: string, check: () => Promise<T | null | undefined | false>): Promise<T> {
  for (const end = Date.now() + 20_000; Date.now() < end; await new Promise((r) => setTimeout(r, 150))) {
    const value = await check();
    if (value) return value;
  }
  throw new Error(`Waited 20 seconds for: ${what}`);
}

/** Signs in to the CRM and creates the token the way an admin does. */
async function crmToken(stage: Stage, crm: string): Promise<string> {
  const { page } = stage;
  await stage.goto(`${crm}/login`);
  await page.fill('[name="email"]', CRM_USER.email);
  await page.fill('[name="password"]', CRM_USER.password);
  await page.click('form[action$="/login"] button:not([type="button"])');
  await page.waitForURL("**/dashboard");
  await stage.goto(`${crm}/settings/api-tokens`);
  if (page.url().includes("confirm-password")) {
    await page.fill('[name="password"]', CRM_USER.password);
    await page.click('form[action*="confirm-password"] button');
    await page.waitForURL("**/settings/api-tokens");
  }
  await page.click('form[action$="/settings/api-tokens"]:has(#token-name) button');
  return (await page.locator("#plain-token").innerText()).trim();
}

/** The CRM must not know these leads yet: a sold or blocked client can't go through the story again. */
async function assertFresh(crm: string, token: string) {
  for (const { id } of [STAR, LEAVER]) {
    const res = await fetch(`${crm}/api/v1/leads/${id}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    });
    if (res.status === 200) {
      throw new Error(
        "This CRM already went through the demo. Reset its data first: `make fresh` in the wbzcrm folder.",
      );
    }
    if (res.status !== 404) throw new Error(`The CRM's API answered HTTP ${res.status}`);
  }
}

async function story(stage: Stage, crm: string, prospector: Awaited<ReturnType<typeof startProspector>>) {
  const { page } = stage;
  const { origin: app, db, outside } = prospector;
  const lead = async (id: string) => (await db.select().from(companies).where(eq(companies.id, id)))[0];
  const stageIs = (id: string, wanted: string) =>
    until(`the lead at "${wanted}"`, async () => (await lead(id))?.stage === wanted);
  const sync = async () => {
    await stage.goto(`${app}/crm`);
    await stage.click(page.getByRole("button", { name: "Sync now" }), { read: 1.6 });
    await page.locator(".flash.ok").waitFor();
  };

  await stage.say("", "Webcraftz Prospector e wbzcrm, do primeiro contato à venda.");
  await stage.show(
    cardPage("Dois sistemas, uma venda", [
      "O Prospector encontra empresas, mostra o que melhorar e conversa com quem responde.",
      "O CRM cuida da negociação. Os dois conversam por API.",
    ]),
  );
  await stage.hold(5, { pointer: false });

  // ---- 1. Audit, draft and approval ------------------------------------------------
  await until("the drafts", async () => (await db.$count(drafts, eq(drafts.status, "pending"))) >= 6);
  await stage.say("Prospector", "Cada empresa é auditada e recebe uma nota. As melhores aparecem primeiro.");
  await stage.goto(`${app}/leads?sort=priority`);
  await stage.click(page.locator(`a[href="/leads/${STAR.id}"]`).first(), { read: 3 });
  await stage.say(
    "Prospector",
    "A auditoria vira frases com prova: 9,2 s para abrir no celular, sem botão de WhatsApp.",
  );
  await stage.click(page.locator('a[href$="?tab=audit"]').first(), { read: 0.8 });
  await page.getByText("9,2s").first().waitFor();
  await stage.hold(4.5);

  const [first] = await db
    .select({ id: drafts.id })
    .from(drafts)
    .where(and(eq(drafts.companyId, STAR.id), eq(drafts.variant, "A")));
  if (!first) throw new Error("The lead has no draft");
  await stage.say(
    "Prospector",
    "A IA escreve o e-mail a partir desses achados. Nada sai sem a aprovação de uma pessoa.",
  );
  await stage.goto(`${app}/approvals?id=${first.id}`);
  await stage.hold(4.5);
  await stage.click(page.locator('button[data-key="a"]'), { read: 0.6 });
  await page.locator(".flash.ok").waitFor();
  await stageIs(STAR.id, "contacted");

  // ---- 2. The lead answers on WhatsApp ---------------------------------------------
  const mail = outside.mails.find((m) => m.to === "contato@odonto-girassol.test");
  if (!mail) throw new Error("The email did not go out");
  if (!/\/o\//.test(mail.text)) throw new Error("The email has no opt-out link");
  await stage.say("Lead", "A clínica recebe o e-mail e toca no link do WhatsApp.");
  await stage.show(
    mailPage({ from: `${mail.from.name} <${mail.from.address}>`, subject: mail.subject, text: mail.text }),
  );
  await stage.click(page.locator("#link").first(), { read: 3.2 });
  const opening = new URL(/https:\/\/wa\.me\/\S+/.exec(mail.text)?.[0] ?? "").searchParams.get("text") as string;
  const chat = (seconds: number) =>
    stage.show(chatPage(outside.chat, outside.steps)).then(() => stage.hold(seconds, { pointer: false }));
  const answered = (n: number) => until(`answer ${n} on WhatsApp`, async () => outside.chat.length >= n);

  await stage.say("Lead", "O lead escreve primeiro. O assistente já sabe quem é e o que a auditoria achou.");
  await outside.write(STAR, opening);
  await chat(1.4);
  await answered(2);
  await chat(5);
  await stage.say("Lead", "O assistente entende a dor, o prazo e quem decide, e oferece horários livres da agenda.");
  await outside.write(STAR, "Sim, muita gente desiste e liga. Eu que decido, queria resolver logo");
  await chat(1.4);
  await answered(4);
  await stageIs(STAR.id, "qualified");
  await chat(5.5);
  const slot = outside.chat.at(-1)?.choices?.[0];
  if (!slot) throw new Error("The agent offered no times");
  await stage.click(page.getByRole("button", { name: slot.title }), { read: 0.3 });
  await stage.say("Lead", "Um toque no horário e a conversa está marcada.");
  await outside.write(STAR, slot.title, slot.value);
  await chat(1.4);
  await answered(6);
  await stageIs(STAR.id, "call_booked");
  await chat(4.5);

  // ---- 3. To the CRM ---------------------------------------------------------------
  await stage.say("Prospector", "Quem respondeu vai para o CRM, em até um minuto. Aqui sincronizamos na hora.");
  await sync();
  await until("both leads in the CRM", async () => (await db.$count(crmLinks, eq(crmLinks.status, "synced"))) === 2);
  await stage.hold(2.5);

  await stage.say("CRM", "Os dois leads chegam ao funil, já em Qualificado.");
  await stage.goto(`${crm}/pipeline`);
  const card = (name: string) =>
    page.locator("article").filter({ has: page.locator('a[href*="/clients/"]', { hasText: name }) });
  const column = (code: string) => page.locator(`section[aria-labelledby="column-${code}-title"]`);
  for (const { name } of [STAR, LEAVER]) {
    await column("qualificado").locator(card(name)).waitFor();
  }
  await stage.scrollTo(card(STAR.name));
  await stage.hold(3.5);
  await stage.say("CRM", "A ficha traz as notas, os achados da auditoria e o que o lead contou no WhatsApp.");
  await stage.click(card(STAR.name).locator('a[href*="/clients/"]'), { read: 0.4 });
  const fromProspector = page.locator('section[aria-labelledby="prospector-title"]');
  await fromProspector.getByText("9,2s").waitFor();
  await stage.scrollTo(fromProspector);
  await stage.hold(6);

  // ---- 4. The sale -----------------------------------------------------------------
  await stage.say("CRM", "A venda acontece no CRM: proposta com valor, negociação e fechamento.");
  await stage.goto(`${crm}/pipeline`);
  await card(STAR.name).locator("h3 a").click();
  await page.fill('[name="title"]', "Site novo com agendamento");
  await page.fill('[name="value"]', VALUE);
  await page.selectOption('[name="stage"]', "proposta");
  await stage.click(page.locator('main form button:not([type="button"])').first(), { read: 1.8 });
  await page.waitForURL("**/pipeline");
  for (const [from, to] of [
    ["proposta", "negociacao"],
    ["negociacao", "ganho"],
  ] as const) {
    const here = column(from).locator(card(STAR.name));
    await here.waitFor();
    await stage.click(here.locator(`button[wire\\:click*="'${to}'"]`).first(), { read: 0.5 });
    await column(to).locator(card(STAR.name)).waitFor();
  }
  await stage.scrollTo(column("ganho").locator(card(STAR.name)));
  await stage.hold(2.5);

  await stage.say("Prospector", "O resultado volta: em produção por webhook assinado, aqui pela leitura da API.");
  await sync();
  await stageIs(STAR.id, "won");
  await stage.goto(`${app}/leads/${STAR.id}`);
  await stage.hold(2);
  await stage.say(
    "Prospector",
    "O lead aparece como ganho, com o histórico completo da primeira auditoria até a venda.",
  );
  const move = page.getByText("deal moved in the CRM").first();
  await move.waitFor();
  await stage.scrollTo(move);
  await stage.hold(4.5);

  // ---- 5. The opt-out --------------------------------------------------------------
  await stage.say("CRM", "Outra cliente pede para não ser mais contatada. O pedido é registrado no CRM (LGPD).");
  await stage.goto(`${crm}/pipeline`);
  await card(LEAVER.name).locator('a[href*="/clients/"]').click();
  await page.waitForURL("**/clients/*");
  await stage.click(page.locator(`button[x-on\\:click*="opt-out-client"]`).first(), { read: 1 });
  const confirm = page.locator('form[action$="/opt-out"] button');
  await confirm.waitFor();
  await stage.hold(2.5);
  await stage.click(confirm, { read: 0.4 });
  await page.waitForLoadState();
  await stage.hold(2);
  await stage.say(
    "Prospector",
    "O Prospector para de escrever. A lista de saída guarda só códigos, que não revelam o contato.",
  );
  await sync();
  await stageIs(LEAVER.id, "opted_out");
  await until("the opt-out list", async () => (await db.$count(suppressions)) > 0);
  await stage.goto(`${app}/leads/${LEAVER.id}`);
  await stage.hold(2.5);
  await stage.goto(`${app}/suppressions`);
  await stage.hold(3.5);

  // ---- 6. The numbers --------------------------------------------------------------
  await stage.say("CRM", "No painel, a venda já conta nos resultados de quem veio do Prospector.");
  await stage.goto(`${crm}/dashboard`);
  await stage.hold(2);
  await stage.scrollTo(page.locator("#sources-title"));
  await stage.hold(4);
  await stage.say("", "Tudo rodou nos sistemas reais, com empresas inventadas.");
  await stage.show(
    cardPage("Da auditoria à venda, sem digitar nada duas vezes", [
      "Prospector: TypeScript, Hono e Postgres. CRM: Laravel, Livewire e MySQL.",
      "webcraftz.com.br",
    ]),
  );
  await stage.hold(5, { pointer: false });
}

const crm = new URL(args.crm).origin;
if (!isLocal(crm)) throw new Error("The demo only runs against a CRM on this computer.");
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is not set (see .env.example).");

const stage = await Stage.open({
  video: Boolean(args.video),
  headed: args.headed,
  browserPath: process.env.DEMO_BROWSER,
});
let prospector: Awaited<ReturnType<typeof startProspector>> | null = null;
try {
  const token = await crmToken(stage, crm);
  await assertFresh(crm, token);
  prospector = await startProspector({ databaseUrl, crmUrl: crm, crmToken: token, port: Number(args.port) });
  await story(stage, crm, prospector);
  console.log("Every step passed.");
  if (args.video) {
    console.log("Making the video…");
    const { seconds } = await stage.film(args.video);
    console.log(`${args.video}: ${Math.round(seconds)} seconds`);
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  console.error(`The page at that moment: ${await stage.evidence()}`);
  process.exitCode = 1;
} finally {
  await prospector?.stop();
  await stage.close();
}
// The local queue may still hold timers for reminders.
process.exit();
