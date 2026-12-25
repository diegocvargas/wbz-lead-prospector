/**
 * `pnpm calendar:auth`: signs in to Google once and prints the refresh token
 * that lets the app read free times and create calls. Uses a "Desktop app"
 * OAuth client and a one-time local address, so nothing is exposed or stored.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const envFile = fileURLToPath(new URL("../../../.env", import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);
const { GOOGLE_CALENDAR_CLIENT_ID: clientId, GOOGLE_CALENDAR_CLIENT_SECRET: clientSecret } = process.env;
if (!clientId || !clientSecret) {
  console.error("Set GOOGLE_CALENDAR_CLIENT_ID and GOOGLE_CALENDAR_CLIENT_SECRET in .env first (see the README).");
  process.exit(1);
}

const state = randomBytes(24).toString("base64url");
const verifier = randomBytes(48).toString("base64url");
const server = createServer();
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
url.search = new URLSearchParams({
  client_id: clientId,
  redirect_uri: redirectUri,
  response_type: "code",
  scope: [
    "https://www.googleapis.com/auth/calendar.freebusy",
    "https://www.googleapis.com/auth/calendar.events.owned",
  ].join(" "),
  access_type: "offline",
  prompt: "consent",
  state,
  code_challenge: createHash("sha256").update(verifier).digest("base64url"),
  code_challenge_method: "S256",
}).toString();
console.log(`Open this address in the browser and sign in with the account that owns the calendar:\n\n${url}\n`);

const code = await new Promise<string>((resolve, reject) => {
  server.on("request", (req, res) => {
    const query = new URL(req.url ?? "/", redirectUri).searchParams;
    if (query.get("state") !== state) return void res.writeHead(400).end("Unexpected request.");
    const value = query.get("code");
    res.end(value ? "Done. You can close this tab." : "Google did not give access. See the terminal.");
    if (value) resolve(value);
    else reject(new Error(`Google answered: ${query.get("error") ?? "no code"}`));
  });
}).finally(() => server.close());

const answer = await fetch("https://oauth2.googleapis.com/token", {
  method: "POST",
  body: new URLSearchParams({
    grant_type: "authorization_code",
    client_id: clientId,
    client_secret: clientSecret,
    code,
    code_verifier: verifier,
    redirect_uri: redirectUri,
  }),
});
if (!answer.ok) throw new Error(`Google answered HTTP ${answer.status}`);
const token = z.object({ refresh_token: z.string() }).parse(await answer.json());
console.log(`Add this line to .env (and set it as a secret in production). Treat it like a password:

GOOGLE_CALENDAR_REFRESH_TOKEN=${token.refresh_token}`);
