import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { type Browser, chromium, type Locator, type Page } from "playwright-core";
import { esc } from "./screens.ts";

/**
 * Drives one browser tab through both systems. With `video`, every step is
 * also photographed, and ffmpeg turns the photos into a film: pointer, clicks,
 * fades and captions are drawn there, so the pages are filmed as they are.
 */

const run = promisify(execFile);
const VIEW = { width: 1280, height: 640 };
const SCALE = 1.5;
const [W, H, STRIP] = [VIEW.width * SCALE, VIEW.height * SCALE, 120];
const FPS = 30;
const FADE = 0.3;
const SCROLL_FRAMES = 22;

type Point = { x: number; y: number };
type Where = "Prospector" | "CRM" | "Lead" | "";
interface Shot {
  /** Numbered photos, 30 a second. The last one stays. */
  frames: string[];
  seconds: number;
  caption: string;
  from: Point;
  to: Point;
  click: boolean;
  pointer: boolean;
}
const COLOR: Record<Where, string> = { Prospector: "#2f6fed", CRM: "#c2571a", Lead: "#0b7a5c", "": "transparent" };

export class Stage {
  private readonly shots: Shot[] = [];
  private readonly captions = new Map<string, string>();
  private caption = "";
  private pointer = true;
  private at: Point = { x: 640, y: 420 };
  private n = 0;

  private constructor(
    private readonly browser: Browser,
    readonly page: Page,
    private readonly studio: Page,
    private readonly dir: string | null,
  ) {}

  static async open(o: { video: boolean; headed: boolean; browserPath: string | undefined }): Promise<Stage> {
    const browser = await chromium.launch({
      headless: !o.headed,
      // Date fields follow the browser's own language, not the page's.
      args: ["--lang=pt-BR"],
      env: { ...process.env, LANG: "pt_BR.UTF-8", LANGUAGE: "pt_BR" } as Record<string, string>,
      ...(o.browserPath ? { executablePath: o.browserPath } : { channel: "chrome" }),
    });
    const context = await browser.newContext({
      viewport: VIEW,
      deviceScaleFactor: o.video ? SCALE : 1,
      locale: "pt-BR",
      timezoneId: "America/Sao_Paulo",
      colorScheme: "light",
      reducedMotion: "reduce",
    });
    context.setDefaultTimeout(15_000);
    // tsx wraps named functions in a helper, which must exist in the page for the functions sent to it.
    await context.addInitScript("globalThis.__name = (f) => f");
    const page = await context.newPage();
    // Draws captions and the pointer. Never in the film itself.
    const studio = await browser.newPage({ viewport: { width: W, height: STRIP } });
    const dir = o.video ? await mkdtemp(join(tmpdir(), "crm-demo-")) : null;
    return new Stage(browser, page, studio, dir);
  }

  /** What the strip under the page says from now on. */
  async say(where: Where, text: string) {
    if (!this.dir) return console.log(`${where ? `[${where}] ` : ""}${text}`);
    const key = `${where}|${text}`;
    let file = this.captions.get(key);
    if (!file) {
      file = join(this.dir, `caption-${this.captions.size}.png`);
      await this.studio.setContent(`<!doctype html><meta charset="utf-8"><style>
        body { margin: 0; height: ${STRIP}px; box-sizing: border-box; padding: 0 44px; display: flex; align-items: center; gap: 28px;
          background: #0f1b33; color: #fff; font: 31px/1.25 system-ui, "Segoe UI", Roboto, "Noto Sans", Arial, sans-serif }
        b { background: ${COLOR[where]}; border-radius: 8px; padding: 8px 18px; font-size: 25px; font-weight: 600 }
        span { flex: 1 } small { color: #8fa3c8; font-size: 19px; text-align: right; white-space: nowrap }
      </style>${where ? `<b>${where}</b>` : ""}<span>${esc(text)}</span><small>Dados fictícios<br>IA e WhatsApp simulados</small>`);
      await this.studio.screenshot({ path: file });
      this.captions.set(key, file);
    }
    this.caption = file;
  }

  async goto(url: string) {
    const res = await this.page.goto(url);
    if (!res?.ok()) throw new Error(`${url} answered HTTP ${res?.status()}`);
  }

  /** A page of the demo's own (title card, phone), without a pointer unless it is clicked. */
  async show(html: string) {
    await this.page.goto("about:blank");
    await this.page.setContent(html);
  }

  /** Stay on what is on the screen, for reading. */
  async hold(seconds: number, o: { pointer?: boolean } = {}) {
    if (!this.dir) return;
    this.pointer = o.pointer ?? true;
    this.add([await this.photo()], seconds, this.at, false);
  }

  /** Bring something into view as a person would, scrolling. `onlyIfHidden` leaves alone what can be seen already. */
  async scrollTo(target: Locator, o: { onlyIfHidden?: boolean } = {}) {
    if (!this.dir) return target.scrollIntoViewIfNeeded();
    const moves = await target.evaluate((el, onlyIfHidden) => {
      /** Both systems may keep a bar at the top of the page. */
      const HEADER = 64;
      const plan: { el: Element; axis: "scrollTop" | "scrollLeft"; from: number; to: number }[] = [];
      let box = el.getBoundingClientRect();
      const seen = box.top >= HEADER && box.bottom <= innerHeight - 8 && box.left >= 0 && box.right <= innerWidth;
      if (onlyIfHidden && seen) return 0;
      for (let up = el.parentElement; up; up = up.parentElement) {
        const root = up === document.documentElement;
        const style = getComputedStyle(up);
        const view = root ? new DOMRect(0, 0, innerWidth, innerHeight) : up.getBoundingClientRect();
        const add = (axis: "scrollTop" | "scrollLeft", wanted: number, max: number) => {
          const from = up[axis];
          const to = Math.round(Math.max(0, Math.min(max, from + wanted)));
          if (Math.abs(to - from) < 4) return;
          plan.push({ el: up, axis, from, to });
          const d = from - to;
          box = new DOMRect(
            box.x + (axis === "scrollLeft" ? d : 0),
            box.y + (axis === "scrollTop" ? d : 0),
            box.width,
            box.height,
          );
        };
        const scrolls = (overflow: string) => root || /auto|scroll/.test(overflow);
        if (up.scrollHeight > up.clientHeight && scrolls(style.overflowY)) {
          const room = Math.max(HEADER + 16, (view.height - box.height) / 2);
          add("scrollTop", box.top - view.top - Math.min(room, 160), up.scrollHeight - up.clientHeight);
        }
        if (
          up.scrollWidth > up.clientWidth &&
          scrolls(style.overflowX) &&
          (box.right > view.right || box.left < view.left)
        ) {
          add("scrollLeft", box.left - view.left - (view.width - box.width) / 2, up.scrollWidth - up.clientWidth);
        }
      }
      (window as unknown as { demoPlan: typeof plan }).demoPlan = plan;
      return plan.length;
    }, Boolean(o.onlyIfHidden));
    if (!moves) return;
    const frames: string[] = [];
    for (let i = 1; i <= SCROLL_FRAMES; i++) {
      const p = i / SCROLL_FRAMES;
      await this.page.evaluate(
        (k) => {
          type Plan = { el: Element; axis: "scrollTop" | "scrollLeft"; from: number; to: number }[];
          for (const m of (window as unknown as { demoPlan: Plan }).demoPlan)
            m.el[m.axis] = m.from + (m.to - m.from) * k;
        },
        p * p * (3 - 2 * p),
      );
      frames.push(await this.photo());
    }
    this.add(frames, SCROLL_FRAMES / FPS, this.at, false);
  }

  async click(target: Locator, o: { read?: number } = {}) {
    await this.scrollTo(target, { onlyIfHidden: true });
    if (this.dir) {
      const box = await target.boundingBox();
      if (!box) throw new Error("Nothing to click: the element is not on the screen");
      this.pointer = true;
      const to = { x: box.x + Math.min(box.width / 2, 90), y: box.y + box.height / 2 };
      this.add([await this.photo()], (o.read ?? 0.6) + 1.2, to, true);
      this.at = to;
    }
    await target.click();
  }

  private async photo(): Promise<string> {
    const path = join(this.dir as string, `photo-${String(this.n++).padStart(5, "0")}.jpg`);
    await this.page.screenshot({ path, type: "jpeg", quality: 95 });
    return path;
  }

  private add(frames: string[], seconds: number, to: Point, click: boolean) {
    this.shots.push({ frames, seconds, caption: this.caption, from: this.at, to, click, pointer: this.pointer });
  }

  /** Photo of the page as it is, for looking into a failure. */
  async evidence(): Promise<string> {
    const path = join(await mkdtemp(join(tmpdir(), "crm-demo-error-")), "page.png");
    await this.page.screenshot({ path });
    return path;
  }

  /** Each shot becomes a short clip; the clips are joined without encoding again. */
  async film(out: string): Promise<{ seconds: number }> {
    const dir = this.dir;
    if (!dir) throw new Error("Nothing was filmed");
    const draw = async (name: string, size: number, svg: string) => {
      const path = join(dir, `${name}.png`);
      await this.studio.setViewportSize({ width: size, height: size });
      await this.studio.setContent(
        `<style>body{margin:0}</style><svg width="${size}" height="${size}" viewBox="0 0 40 40">${svg}</svg>`,
      );
      await this.studio.screenshot({ path, omitBackground: true });
      return path;
    };
    const arrow = await draw(
      "pointer",
      48,
      '<path d="M4 2v28l7-6 5 11 5-2-5-11h10z" fill="#111" stroke="#fff" stroke-width="2.5" stroke-linejoin="round"/>',
    );
    const ring = await draw(
      "ring",
      90,
      '<circle cx="20" cy="20" r="17" fill="#2f6fed44" stroke="#2f6fed" stroke-width="2.5"/>',
    );

    const clip = async (s: Shot, i: number): Promise<string> => {
      const path = join(dir, `clip-${i}.mp4`);
      const list = join(dir, `frames-${i}.txt`);
      await writeFile(list, [...s.frames, s.frames.at(-1)].map((f) => `file '${f}'\nduration ${1 / FPS}`).join("\n"));
      const previous = this.shots[i - 1]?.frames.at(-1);
      // A scroll goes on from the photo before it.
      const fade = previous && s.frames.length === 1 ? FADE : 0;
      const still = (file: string) => ["-loop", "1", "-framerate", String(FPS), "-i", file];
      const leave = Math.max(0, s.seconds - 1.1);
      const p = `clip((t-${leave})/0.7,0,1)`;
      const move = (a: number, b: number) => `${a * SCALE}+${(b - a) * SCALE}*${p}*${p}*(3-2*${p})`;
      const hit = s.seconds - 0.35;
      const chain = [
        `[0:v]fps=${FPS},tpad=stop_mode=clone:stop_duration=${s.seconds},format=yuv420p,setsar=1,settb=1/${FPS}[now]`,
        fade
          ? `[1:v]format=yuv420p,setsar=1,settb=1/${FPS}[old];[old][now]xfade=transition=fade:duration=${fade}:offset=0[base]`
          : "[now]null[base]",
        `[base]pad=${W}:${H + STRIP}[tall];[tall][2:v]overlay=0:${H}[said]`,
        `[said][4:v]overlay=${s.to.x * SCALE - 45}:${s.to.y * SCALE - 45}:enable='${s.click ? `gte(t,${hit})` : "0"}'[rung]`,
        `[rung][3:v]overlay=x='${move(s.from.x, s.to.x)}':y='${move(s.from.y, s.to.y)}':enable='${s.pointer ? 1 : 0}'[out]`,
      ].join(";");
      await run("ffmpeg", [
        ...["-v", "error", "-y", "-threads", "2", "-f", "concat", "-safe", "0", "-i", list],
        ...[...still(previous ?? (s.frames[0] as string)), ...still(s.caption), ...still(arrow), ...still(ring)],
        ...["-filter_complex", chain, "-map", "[out]", "-t", s.seconds.toFixed(3), "-r", String(FPS)],
        ...[
          "-c:v",
          "libx264",
          "-preset",
          "medium",
          "-crf",
          "19",
          "-pix_fmt",
          "yuv420p",
          "-video_track_timescale",
          "15360",
          path,
        ],
      ]);
      return path;
    };

    const clips: string[] = new Array(this.shots.length);
    let next = 0;
    const worker = async () => {
      while (next < this.shots.length) {
        const i = next++;
        clips[i] = await clip(this.shots[i] as Shot, i);
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.floor(availableParallelism() / 2)) }, worker));
    const list = join(dir, "clips.txt");
    await writeFile(list, clips.map((c) => `file '${c}'`).join("\n"));
    // pnpm runs this inside apps/server; the path is relative to where the person typed it.
    const target = resolve(process.env.INIT_CWD ?? ".", out);
    await mkdir(dirname(target), { recursive: true });
    await run("ffmpeg", [
      ...[
        "-v",
        "error",
        "-y",
        "-f",
        "concat",
        "-safe",
        "0",
        "-i",
        list,
        "-c",
        "copy",
        "-movflags",
        "+faststart",
        target,
      ],
    ]);
    return { seconds: this.shots.reduce((sum, s) => sum + s.seconds, 0) };
  }

  async close() {
    await this.browser.close();
    if (this.dir && existsSync(this.dir)) await rm(this.dir, { recursive: true, force: true });
  }
}
