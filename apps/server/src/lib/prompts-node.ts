import { readFileSync } from "node:fs";
import { PROMPT_FILES, type PromptName, type Prompts } from "./prompts.ts";

/** Node only. On Workers, worker.ts imports the same files as text modules. */
export function loadPrompts(): Prompts {
  return Object.fromEntries(
    (Object.entries(PROMPT_FILES) as [PromptName, string][]).map(([name, file]) => [
      name,
      readFileSync(new URL(`../../../../prompts/${file}`, import.meta.url), "utf8"),
    ]),
  ) as Prompts;
}
