import { readFileSync } from "node:fs";
import type { ChatLine } from "./outside.ts";

/** The pages that belong to neither system: the title cards and the lead's phone. */

const asset = (name: string) => readFileSync(new URL(`./assets/${name}.svg`, import.meta.url)).toString("base64");
export const LOGO = {
  prospector: `data:image/svg+xml;base64,${asset("prospector")}`,
  crm: `data:image/svg+xml;base64,${asset("crm")}`,
};
export const esc = (s: string) =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const FONT = `font-family: system-ui, "Segoe UI", Roboto, "Noto Sans", Arial, sans-serif`;

export const cardPage = (title: string, lines: string[]) => `<!doctype html><meta charset="utf-8"><style>
  body { margin: 0; height: 100vh; display: grid; place-content: center; justify-items: center; text-align: center;
    background: #0f1b33; color: #fff; ${FONT} }
  .logos { display: flex; align-items: center; gap: 28px; margin-bottom: 36px; font-size: 40px; color: #8fa3c8 }
  img { width: 104px; height: 104px }
  h1 { font-size: 46px; margin: 0 0 20px; font-weight: 650 }
  p { font-size: 22px; margin: 5px 0; color: #c6d2ea; max-width: 860px; line-height: 1.45 }
</style><div class="logos"><img src="${LOGO.prospector}" alt=""><span>+</span><img src="${LOGO.crm}" alt=""></div>
<h1>${esc(title)}</h1>${lines.map((l) => `<p>${esc(l)}</p>`).join("")}`;

const PHONE_CSS = `
  * { box-sizing: border-box }
  body { margin: 0; height: 100vh; display: flex; justify-content: center; align-items: center; gap: 72px;
    background: #e8ecf3; color: #16213a; ${FONT} }
  .phone { width: 392px; height: 596px; background: #fff; border: 9px solid #16213a; border-radius: 38px; overflow: hidden;
    display: flex; flex-direction: column }
  header { padding: 14px 18px; font-size: 16px; font-weight: 600 }
  header small { display: block; font-weight: 400; font-size: 12px; opacity: .8 }
  aside { width: 440px }
  aside h2 { font-size: 22px; margin: 0 0 6px }
  aside p { margin: 0 0 20px; color: #51607d; font-size: 16px; line-height: 1.45 }
  aside li { background: #fff; border-left: 4px solid #2f6fed; border-radius: 6px; padding: 12px 16px; margin: 10px 0;
    font-size: 16px; line-height: 1.4; list-style: none }
  aside ul { margin: 0; padding: 0 }`;
const link = (s: string) =>
  esc(s).replace(/https?:\/\/\S+/g, (u) => `<a id="link">${u.length > 44 ? `${u.slice(0, 44)}…` : u}</a>`);

export const mailPage = (m: {
  from: string;
  subject: string;
  text: string;
}) => `<!doctype html><meta charset="utf-8"><style>
  ${PHONE_CSS}
  .phone { width: 520px }
  header { background: #f3f5f9 }
  .mail { padding: 16px 20px; font-size: 14.5px; line-height: 1.45; white-space: pre-line; overflow: hidden; overflow-wrap: anywhere }
  a { color: #1f5fe0; text-decoration: underline; cursor: pointer; overflow-wrap: anywhere }
</style><div class="phone"><header>${esc(m.subject)}<small>${esc(m.from)}</small></header>
<div class="mail">${link(m.text)}</div></div>
<aside><h2>Do outro lado</h2><p>O e-mail chega em texto simples, com o link do WhatsApp e a saída da lista em um clique.</p>
<ul><li>O link leva um código que diz qual lead está escrevendo.</li></ul></aside>`;

export const chatPage = (chat: ChatLine[], steps: string[]) => `<!doctype html><meta charset="utf-8"><style>
  ${PHONE_CSS}
  header { background: #0b7a5c; color: #fff }
  .chat { flex: 1; background: #efe9e0; padding: 12px; display: flex; flex-direction: column; justify-content: flex-end; gap: 8px;
    overflow: hidden; font-size: 14px; line-height: 1.38 }
  .chat div { max-width: 84%; padding: 8px 11px; border-radius: 9px; white-space: pre-line; overflow-wrap: anywhere }
  .bot { background: #fff; align-self: flex-start } .lead { background: #d6f5cf; align-self: flex-end }
  button { display: block; width: 100%; margin-top: 6px; padding: 7px; border: 1px solid #cfd8e3; border-radius: 7px;
    background: #f7fafc; color: #0b6bcb; font: inherit; cursor: pointer }
</style><div class="phone"><header>Webcraftz<small>assistente virtual</small></header><div class="chat">${chat
  .map(
    (m, i) =>
      `<div class="${m.from}">${esc(m.text)}${
        i === chat.length - 1 && m.choices ? m.choices.map((c) => `<button>${esc(c.title)}</button>`).join("") : ""
      }</div>`,
  )
  .join("")}</div></div>
<aside><h2>O que o Prospector está fazendo</h2><p>O assistente só responde a quem escreve primeiro.</p>
<ul>${steps.map((s) => `<li>${esc(s)}</li>`).join("")}</ul></aside>`;
