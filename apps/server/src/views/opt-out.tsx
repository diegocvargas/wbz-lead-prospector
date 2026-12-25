import type { AppConfig } from "@wbz/core";
import { DOCTYPE } from "./layout.tsx";

/** Public page, seen by the people we wrote to. In Portuguese, and it never shows lead data. */
export function OptOutPage(p: { brand: AppConfig["brand"]; state: "ask" | "done" | "invalid" }) {
  const contact = p.brand.replyTo ?? p.brand.senderEmail;
  return (
    <>
      {DOCTYPE}
      <html lang="pt-BR">
        <head>
          <meta charset="utf-8" />
          <meta name="viewport" content="width=device-width, initial-scale=1" />
          <meta name="robots" content="noindex, nofollow" />
          <title>Não receber mais mensagens · {p.brand.name}</title>
          <link rel="stylesheet" href="/o/opt-out.css" />
          {p.state === "ask" && <script src="/o/opt-out.js" defer />}
        </head>
        <body>
          <main>
            <p class="brand">{p.brand.name}</p>
            {p.state === "ask" && (
              <>
                <h1>Não receber mais mensagens?</h1>
                <p>Clique no botão e a sua empresa sai da nossa lista para sempre.</p>
                <form method="post">
                  <button type="submit">Não quero receber mais</button>
                </form>
              </>
            )}
            {p.state === "done" && (
              <>
                <h1>Pronto, você não vai receber mais nada.</h1>
                <p>O contato da sua empresa entrou na nossa lista de bloqueio permanente. Desculpe o incômodo.</p>
              </>
            )}
            {p.state === "invalid" && (
              <>
                <h1>Este link não é válido.</h1>
                <p>
                  Ele pode ter sido cortado pelo seu programa de e-mail. Responda a mensagem com a palavra "remover"
                  {contact ? ` ou escreva para ${contact}` : ""} e nós tiramos você da lista.
                </p>
              </>
            )}
          </main>
        </body>
      </html>
    </>
  );
}

export const OPT_OUT_JS = `document.querySelector("form")?.requestSubmit();`;

export const OPT_OUT_CSS = `
body { margin:0; font:16px/1.5 system-ui, -apple-system, Segoe UI, sans-serif; color:#1d1d1f; background:#fafafa; }
main { max-width:32rem; margin:15vh auto 0; padding:24px; }
h1 { font-size:22px; line-height:1.3; margin:0 0 12px; text-wrap:balance; }
.brand { color:#6b6b70; margin:0 0 16px; }
button { font:inherit; min-height:44px; padding:8px 16px; border:0; border-radius:8px; background:#0b5cad; color:#fff; cursor:pointer; }
button:focus-visible { outline:2px solid #0b5cad; outline-offset:2px; }
`;
