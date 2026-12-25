import { createHmac } from "node:crypto";
import type { EmailSender, OutgoingEmail } from "../src/lib/email.ts";
import type { FetchLike } from "../src/lib/safe-fetch.ts";

/**
 * Everything outside the two systems, faked in this process: Claude, WhatsApp,
 * Google Calendar and the mail server. Any other address fails, except the
 * CRM's, so the demo can't reach a real service or spend anything.
 */

export const WHATSAPP = { numberId: "100000000000001", appSecret: "demo-app-secret-0123456789" };
const MEETING = "https://meet.exemplo.test/girassol";

export interface ChatLine {
  from: "lead" | "bot";
  text: string;
  choices?: { title: string; value: string }[];
}

interface Block {
  type: string;
  [k: string]: unknown;
}
interface ClaudeRequest {
  model: string;
  messages: { role: string; content: string | Block[] }[];
  tools?: unknown[];
  output_config?: { format?: { schema?: { properties?: Record<string, unknown> } } };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class Outside {
  /** What the lead sees on the phone, in order. */
  readonly chat: ChatLine[] = [];
  /** The tools the agent used, in plain words. */
  readonly steps: string[] = [];
  readonly mails: OutgoingEmail[] = [];
  private readonly events = new Map<string, Record<string, unknown>>();
  private n = 0;

  constructor(
    private readonly crmOrigin: string,
    private readonly appOrigin: string,
  ) {}

  readonly email: EmailSender = {
    send: async (mail) => {
      this.mails.push(mail);
      return { providerId: mail.messageId };
    },
  };

  readonly http: FetchLike = async (input, init) => {
    const url = new URL(input);
    if (url.origin === this.crmOrigin) return fetch(input, init);
    const body = () => JSON.parse(String(init.body ?? "{}"));
    switch (url.hostname) {
      case "api.anthropic.com":
        // Long enough for the work to be seen, as with the real one.
        await sleep(300);
        return this.claude(body());
      case "graph.facebook.com":
        return this.whatsapp(body());
      case "oauth2.googleapis.com":
        return json({ access_token: "demo", expires_in: 3600 });
      case "www.googleapis.com":
        return this.calendar(url, init.method ?? "GET", body);
      default:
        throw new TypeError(`The demo does not reach ${url.hostname}`);
    }
  };

  // ---- Claude: written answers, chosen by what is asked ----------------------

  private claude(req: ClaudeRequest): Response {
    const wants = (field: string) => Boolean(req.output_config?.format?.schema?.properties?.[field]);
    const text = (value: unknown): Block[] => [{ type: "text", text: JSON.stringify(value) }];
    const content = req.tools
      ? this.agent(req.messages)
      : wants("fit_adjust")
        ? text(opinion(String(req.messages[0]?.content)))
        : text(drafts(String(req.messages[0]?.content)));
    return json({
      id: `msg_demo_${++this.n}`,
      type: "message",
      role: "assistant",
      model: req.model,
      content,
      stop_reason: req.tools ? "tool_use" : "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 1200, output_tokens: 180, cache_creation_input_tokens: 0, cache_read_input_tokens: 900 },
    });
  }

  private use(name: string, input: unknown): Block {
    return { type: "tool_use", id: `toolu_demo_${++this.n}`, name, input };
  }

  /** The WhatsApp agent. The answers are written, but the tools they call are the app's own. */
  private agent(messages: ClaudeRequest["messages"]): Block[] {
    const last = messages.at(-1)?.content;
    if (Array.isArray(last)) {
      const results = last.map((r) => JSON.parse(String(r.content)) as Record<string, unknown>);
      const error = results.find((r) => r.error);
      if (error) throw new Error(`A tool of the agent refused: ${error.error}`);
      const slots = results.find((r) => r.slots)?.slots as { slot: string; label: string }[] | undefined;
      if (slots) {
        this.steps.push("Consultou os horários livres na agenda");
        return [
          this.use("reply", {
            text: "Entendi, Ana. Dá para resolver isso. Posso marcar uma conversa de 20 minutos, sem custo, para mostrar o que mudaria no site. Qual horário fica melhor?",
            choices: slots.slice(0, 3).map((s) => ({ title: s.label, value: s.slot })),
          }),
        ];
      }
      const booked = results.find((r) => r.booked);
      if (booked) {
        this.steps.push("Marcou a conversa na agenda e programou os lembretes");
        return [
          this.use("reply", {
            text: `Marcado para ${booked.booked}! O link da chamada é ${MEETING}\n\nTe lembro por aqui antes da conversa.`,
          }),
        ];
      }
    }
    const said = String(last);
    const slot = /\[tapped a choice, value: ([^\]]+)\]/.exec(said)?.[1];
    if (slot) return [this.use("book_call", { slot })];
    if (/\[ref:/.test(said)) {
      this.steps.push("Reconheceu o lead pelo código do link e leu a auditoria do site");
      return [
        this.use("reply", {
          text: "Oi, Ana! Sou o assistente virtual da Webcraftz. Vi que o site da Odonto Girassol leva 9,2s para carregar no celular. Isso tem atrapalhado os agendamentos?",
        }),
      ];
    }
    this.steps.push("Salvou a qualificação: dor, serviço, prazo e quem decide");
    return [
      this.use("update_qualification", {
        main_pain: "O site demora para abrir e os pacientes desistem de agendar",
        service_interest: "website",
        timeline: "urgent",
        decision_maker: true,
      }),
      this.use("get_available_slots", {}),
    ];
  }

  // ---- WhatsApp ----------------------------------------------------------------

  private whatsapp(body: Record<string, unknown>): Response {
    if (body.status === "read") return json({ success: true });
    const m = body as {
      text?: { body: string };
      interactive?: { body: { text: string }; action: { buttons?: { reply: { id: string; title: string } }[] } };
    };
    const buttons = m.interactive?.action.buttons;
    this.chat.push({
      from: "bot",
      text: m.text?.body ?? m.interactive?.body.text ?? "",
      ...(buttons ? { choices: buttons.map((b) => ({ title: b.reply.title, value: b.reply.id })) } : {}),
    });
    return json({ messages: [{ id: `wamid.demo.out.${++this.n}` }] });
  }

  /** The lead writes, or taps a choice. It arrives as Meta sends it: a signed webhook. */
  async write(who: { waId: string; person: string }, text: string, tapped?: string) {
    this.chat.push({ from: "lead", text });
    const raw = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [
        {
          id: "1",
          changes: [
            {
              field: "messages",
              value: {
                metadata: { phone_number_id: WHATSAPP.numberId },
                contacts: [{ wa_id: who.waId, profile: { name: who.person } }],
                messages: [
                  {
                    from: who.waId,
                    id: `wamid.demo.in.${++this.n}`,
                    timestamp: String(Math.floor(Date.now() / 1000)),
                    ...(tapped
                      ? {
                          type: "interactive",
                          interactive: { type: "button_reply", button_reply: { id: tapped, title: text } },
                        }
                      : { type: "text", text: { body: text } }),
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    const signature = createHmac("sha256", WHATSAPP.appSecret).update(raw).digest("hex");
    const res = await fetch(`${this.appOrigin}/webhooks/whatsapp`, {
      method: "POST",
      body: raw,
      headers: { "Content-Type": "application/json", "X-Hub-Signature-256": `sha256=${signature}` },
    });
    if (!res.ok) throw new Error(`The WhatsApp webhook answered HTTP ${res.status}`);
  }

  // ---- Google Calendar -----------------------------------------------------------

  private calendar(url: URL, method: string, body: () => Record<string, unknown>): Response {
    if (url.pathname.endsWith("/freeBusy")) return json({ calendars: { primary: { busy: [] } } });
    if (method === "POST") {
      const event = { ...body(), status: "confirmed", hangoutLink: MEETING };
      this.events.set(String((event as { id?: unknown }).id), event);
      return json(event);
    }
    const event = this.events.get(decodeURIComponent(url.pathname.split("/").at(-1) ?? ""));
    return event ? json(event) : json({}, 404);
  }
}

/** The model's small adjustment to the score that the rules gave. */
function opinion(prompt: string) {
  const busy = /Girassol|Lua Branca/.test(prompt);
  return {
    fit_adjust: busy ? 10 : -12,
    pay_adjust: busy ? 8 : -12,
    tier: busy ? "A" : "B",
    best_offer: "website",
    one_line_reason: busy
      ? "Muitas avaliações boas, e o site afasta quem chega pelo celular."
      : "Tem o que melhorar, mas o movimento é menor.",
  };
}

/** Two versions of a first email about the site's speed, or the lead's worst finding. */
function drafts(prompt: string) {
  const data = /<data name="lead">\n([\s\S]*?)\n<\/data>/.exec(prompt)?.[1] ?? "{}";
  const lead = JSON.parse(data) as {
    business: string;
    contact: { name: string } | null;
    findings: { id: string; text: string }[];
  };
  const first = lead.contact?.name.split(" ")[0];
  const finding = lead.findings.find((f) => f.id === "slow_mobile") ?? lead.findings[0];
  const evidence = finding ? `Notei uma coisa: ${lowerFirst(finding.text)}` : "Procurei vocês e não achei um site.";
  const used = finding ? [finding.id] : [];
  return {
    version_a: {
      subject: "O site de vocês no celular",
      body: `Oi${first ? `, ${first}` : ""}! Testei a presença da ${lead.business} no Google. ${evidence}\n\nPosso te mandar um vídeo de 2 minutos mostrando os 3 ajustes que mais trariam contatos, sem compromisso. Quer ver? É só responder ou me chamar aqui:\n{{WHATSAPP_LINK}}`,
      angle: "evidência do site",
      findings_used: used,
      rationale: "Começa pelo problema que o próprio lead consegue conferir.",
    },
    version_b: {
      subject: "Clientes que desistem no caminho",
      body: `Oi${first ? `, ${first}` : ""}! Quem procura a ${lead.business} pelo celular pode estar desistindo antes de falar com vocês. ${evidence}\n\nFaço uma lista curta com 3 correções, sem compromisso. Mando por aqui?\n{{WHATSAPP_LINK}}`,
      angle: "clientes perdidos",
      findings_used: used,
      rationale: "Mostra o custo do problema.",
    },
  };
}

const lowerFirst = (s: string) => s.slice(0, 1).toLowerCase() + s.slice(1);
