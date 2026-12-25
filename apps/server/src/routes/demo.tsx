import type { Settings } from "../lib/env.ts";
import { windowLimiter } from "../lib/rate-limit.ts";
import { Layout } from "../views/layout.tsx";
import type { App } from "./shared.ts";

const PER_MINUTE = 120;
const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (ch) => `&#${ch.charCodeAt(0)};`);

/** Origins that may show the demo in a frame: the site it belongs to, with and without www. */
export function demoFrameAncestors(websiteUrl: string): string[] {
  const { protocol, host } = new URL(websiteUrl);
  const bare = host.replace(/^www\./, "");
  return [`${protocol}//${bare}`, `${protocol}//www.${bare}`];
}

/**
 * The public demo (ADR-0003). Registered before every other route: anything
 * that is not a read stops here, whatever the route behind it would do.
 */
export function demoGuard(app: App, { config }: Settings) {
  const allow = windowLimiter(PER_MINUTE, 60_000);
  const banner = `<p class="note-box" role="note"><strong>Demonstração.</strong> Empresas, pessoas e números fictícios, somente leitura. <a href="${escapeHtml(config.brand.websiteUrl)}" target="_blank" rel="noopener">Conheça a ${escapeHtml(config.brand.name)}</a></p>`;
  app.use(async (c, next) => {
    if (!allow(c.req.header("CF-Connecting-IP") ?? "local")) {
      return c.text("Muitos acessos em pouco tempo. Tente de novo em um minuto.", 429, { "Retry-After": "60" });
    }
    if (c.req.method === "GET" || c.req.method === "HEAD") await next();
    else {
      c.res = await c.html(
        <Layout title="Demonstração">
          <h1>Nada foi alterado</h1>
          <p>Esta é a versão de demonstração: dá para navegar por tudo, mas os botões não gravam nem enviam nada.</p>
          <p>
            <a href="/">Voltar ao início</a>
          </p>
        </Layout>,
        403,
      );
    }
    if (c.res.headers.get("Content-Type")?.startsWith("text/html")) {
      const page = await c.res.text();
      c.res = new Response(page.replace('<main id="main">', `$&${banner.replaceAll("$", "$$$$")}`), c.res);
    }
    return;
  });
}
