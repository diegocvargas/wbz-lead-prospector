import { type BookingProvider, type Interval, openSlots, slotAllowed } from "@wbz/core";
import type { DbOrTx } from "@wbz/db";
import { z } from "zod";
import { enqueue } from "./jobs.ts";
import { inDemo, type Runtime } from "./runtime.ts";

/**
 * The operator's calendar, behind one interface: Google Calendar or Cal.com
 * (`booking.provider`). The calendar is the source of truth for a call's time;
 * the `calls` table follows it.
 */

type Rt = Pick<Runtime, "settings" | "http" | "now">;

export class CalendarError extends Error {
  constructor(
    /** True when the change may have happened anyway (a timeout). */
    readonly uncertain: boolean,
    message: string,
  ) {
    super(message);
    this.name = "CalendarError";
  }
}

export interface CalendarEvent {
  externalId: string;
  start: Date;
  end: Date;
  cancelled: boolean;
  meetingUrl: string | null;
  manageUrl: string | null;
}

export interface NewEvent {
  /** Our id for the call. Makes a repeated creation find the first one, where the calendar allows it. */
  callId: string;
  start: Date;
  end: Date;
  title: string;
  description: string;
  attendee: { name: string; email: string | null; phoneE164: string | null };
}

export interface Calendar {
  provider: BookingProvider;
  /** Free starts, soonest first. */
  slots(): Promise<Date[]>;
  create(e: NewEvent): Promise<CalendarEvent>;
  /** May return a new externalId. */
  move(externalId: string, start: Date, end: Date): Promise<CalendarEvent>;
  /** Null when it no longer exists. */
  get(externalId: string): Promise<CalendarEvent | null>;
  /** Removing something already gone is fine. */
  remove(externalId: string): Promise<void>;
}

/** Why the bot can't book, in words for the dashboard. Empty = booking is on. */
export function bookingBlockers(rt: Pick<Runtime, "settings">): string[] {
  if (inDemo(rt)) return [];
  const { env, config } = rt.settings;
  const { provider, calEventTypeId } = config.booking;
  if (!provider) return ["booking.provider is not set in APP_CONFIG"];
  if (provider === "google") {
    return env.GOOGLE_CALENDAR_REFRESH_TOKEN
      ? []
      : ["GOOGLE_CALENDAR_CLIENT_ID, _CLIENT_SECRET and _REFRESH_TOKEN are not set"];
  }
  return [
    ...(env.CAL_API_KEY ? [] : ["CAL_API_KEY is not set"]),
    ...(calEventTypeId ? [] : ["booking.calEventTypeId is not set in APP_CONFIG"]),
  ];
}

/** The configured calendar, or null when booking is off. */
export function calendarFor(
  rt: Rt,
  provider: BookingProvider | null = rt.settings.config.booking.provider,
): Calendar | null {
  const { env } = rt.settings;
  if (provider === "google" && env.GOOGLE_CALENDAR_REFRESH_TOKEN) return googleCalendar(rt);
  if (provider === "cal" && env.CAL_API_KEY) return calCom(rt);
  return null;
}

interface Answer {
  status: number;
  body: unknown;
}

async function request(rt: Rt, name: string, url: string, init: RequestInit): Promise<Answer> {
  let res: Response;
  try {
    res = await rt.http(url, {
      ...init,
      redirect: "manual",
      signal: AbortSignal.timeout(rt.settings.config.booking.timeoutMs),
    });
  } catch {
    throw new CalendarError(true, `No answer from ${name}`);
  }
  return { status: res.status, body: await res.json().catch(() => null) };
}

function parse<T extends z.ZodType>(schema: T, a: Answer, name: string): z.infer<T> {
  if (a.status < 200 || a.status > 299) throw new CalendarError(a.status >= 500, `${name} answered HTTP ${a.status}`);
  const parsed = schema.safeParse(a.body);
  if (!parsed.success) throw new CalendarError(true, `Unexpected answer from ${name}`);
  return parsed.data;
}

const httpsOnly = (url: string | null | undefined) => (url && /^https:\/\//.test(url) ? url : null);
const instant = z.iso.datetime({ offset: true }).transform((v) => new Date(v));

// ---- Google Calendar ---------------------------------------------------------

const GOOGLE = "Google Calendar";
const googleEvent = z.object({
  id: z.string(),
  status: z.string().optional(),
  htmlLink: z.string().optional(),
  hangoutLink: z.string().optional(),
  // An event dragged to "all day" has only a date.
  start: z.object({ dateTime: instant.optional() }).optional(),
  end: z.object({ dateTime: instant.optional() }).optional(),
});

let googleToken: { key: string; value: string; expires: number } | null = null;

async function googleAccessToken(rt: Rt): Promise<string> {
  const { env } = rt.settings;
  const key = `${env.GOOGLE_CALENDAR_CLIENT_ID}:${env.GOOGLE_CALENDAR_REFRESH_TOKEN}`;
  const now = rt.now().getTime();
  if (googleToken?.key === key && googleToken.expires > now) return googleToken.value;
  const answer = await request(rt, "Google sign-in", "https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: env.GOOGLE_CALENDAR_CLIENT_ID ?? "",
      client_secret: env.GOOGLE_CALENDAR_CLIENT_SECRET ?? "",
      refresh_token: env.GOOGLE_CALENDAR_REFRESH_TOKEN ?? "",
    }).toString(),
  });
  if (answer.status === 400 || answer.status === 401) {
    throw new CalendarError(false, "Google refused the refresh token. Run `pnpm calendar:auth` again.");
  }
  const t = parse(z.object({ access_token: z.string(), expires_in: z.number() }), answer, "Google sign-in");
  googleToken = { key, value: t.access_token, expires: now + (t.expires_in - 120) * 1000 };
  return t.access_token;
}

function googleCalendar(rt: Rt): Calendar {
  const cfg = rt.settings.config.booking;
  const base = "https://www.googleapis.com/calendar/v3";
  const events = `${base}/calendars/${encodeURIComponent(cfg.googleCalendarId)}/events`;
  const api = async (method: string, url: string, body?: unknown) =>
    request(rt, GOOGLE, url, {
      method,
      headers: { Authorization: `Bearer ${await googleAccessToken(rt)}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const toEvent = (e: z.infer<typeof googleEvent>): CalendarEvent => {
    const start = e.start?.dateTime;
    const end = e.end?.dateTime;
    return {
      externalId: e.id,
      start: start ?? new Date(0),
      end: end ?? new Date(0),
      cancelled: e.status === "cancelled" || !start || !end,
      meetingUrl: httpsOnly(e.hangoutLink),
      manageUrl: httpsOnly(e.htmlLink),
    };
  };
  const times = (start: Date, end: Date) => ({
    start: { dateTime: start.toISOString(), timeZone: "America/Sao_Paulo" },
    end: { dateTime: end.toISOString(), timeZone: "America/Sao_Paulo" },
  });
  const get = async (id: string) => {
    const answer = await api("GET", `${events}/${encodeURIComponent(id)}`);
    if (answer.status === 404 || answer.status === 410) return null;
    return toEvent(parse(googleEvent, answer, GOOGLE));
  };
  return {
    provider: "google",
    async slots() {
      const now = rt.now();
      const answer = await api("POST", `${base}/freeBusy`, {
        timeMin: now.toISOString(),
        timeMax: new Date(now.getTime() + (cfg.horizonDays + 1) * 86_400_000).toISOString(),
        items: [{ id: cfg.googleCalendarId }],
      });
      const schema = z.object({
        calendars: z.record(
          z.string(),
          z.object({
            busy: z.array(z.object({ start: instant, end: instant })).default([]),
            errors: z.array(z.unknown()).optional(),
          }),
        ),
      });
      const cal = Object.values(parse(schema, answer, GOOGLE).calendars)[0];
      // An error here comes with an empty busy list, which would look like a free calendar.
      if (!cal || cal.errors?.length) throw new CalendarError(false, "Google can't read this calendar");
      return openSlots(now, cal.busy as Interval[], cfg);
    },
    async create(e) {
      const id = googleEventId(e.callId);
      const answer = await api("POST", `${events}?conferenceDataVersion=1&sendUpdates=all`, {
        id,
        summary: e.title,
        description: e.description,
        ...times(e.start, e.end),
        ...(e.attendee.email ? { attendees: [{ email: e.attendee.email, displayName: e.attendee.name }] } : {}),
        conferenceData: { createRequest: { requestId: e.callId, conferenceSolutionKey: { type: "hangoutsMeet" } } },
      });
      const existing = answer.status === 409 ? await get(id) : null;
      return existing ?? toEvent(parse(googleEvent, answer, GOOGLE));
    },
    async move(externalId, start, end) {
      const url = `${events}/${encodeURIComponent(externalId)}?sendUpdates=all`;
      return toEvent(parse(googleEvent, await api("PATCH", url, times(start, end)), GOOGLE));
    },
    get,
    async remove(externalId) {
      const answer = await api("DELETE", `${events}/${encodeURIComponent(externalId)}?sendUpdates=all`);
      if (![200, 204, 404, 410].includes(answer.status)) {
        throw new CalendarError(false, `${GOOGLE} answered HTTP ${answer.status}`);
      }
    },
  };
}

/** Event ids may be chosen by the client (a-v and 0-9), so creating the same call twice hits a 409, not a second event. */
export const googleEventId = (callId: string) => callId.replaceAll("-", "");

// ---- Cal.com -----------------------------------------------------------------

const CAL = "Cal.com";
const calBooking = z.object({
  data: z.object({
    uid: z.string(),
    status: z.string(),
    start: instant,
    end: instant,
    location: z.string().nullish(),
    rescheduledToUid: z.string().nullish(),
  }),
});

function calCom(rt: Rt): Calendar {
  const cfg = rt.settings.config.booking;
  const api = (method: string, path: string, version: string, body?: unknown) =>
    request(rt, CAL, `https://api.cal.com/v2${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${rt.settings.env.CAL_API_KEY}`,
        "cal-api-version": version,
        "Content-Type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const BOOKINGS = "2026-02-25";
  const toEvent = ({ data: b }: z.infer<typeof calBooking>): CalendarEvent => ({
    externalId: b.uid,
    start: b.start,
    end: b.end,
    cancelled: b.status === "cancelled" || b.status === "rejected",
    meetingUrl: httpsOnly(b.location),
    manageUrl: `https://app.cal.com/booking/${encodeURIComponent(b.uid)}`,
  });
  const get = async (uid: string, hops = 0): Promise<CalendarEvent | null> => {
    const answer = await api("GET", `/bookings/${encodeURIComponent(uid)}`, BOOKINGS);
    if (answer.status === 404) return null;
    const booking = parse(calBooking, answer, CAL);
    // Moving a booking there cancels it and creates another.
    const next = booking.data.rescheduledToUid;
    return next && hops < 5 ? get(next, hops + 1) : toEvent(booking);
  };
  return {
    provider: "cal",
    async slots() {
      const now = rt.now();
      const query = new URLSearchParams({
        eventTypeId: String(cfg.calEventTypeId),
        start: now.toISOString(),
        end: new Date(now.getTime() + (cfg.horizonDays + 1) * 86_400_000).toISOString(),
        timeZone: "America/Sao_Paulo",
      });
      const schema = z.object({ data: z.record(z.string(), z.array(z.object({ start: instant }))) });
      const { data } = parse(schema, await api("GET", `/slots?${query}`, "2024-09-04"), CAL);
      return Object.values(data)
        .flat()
        .map((s) => s.start)
        .filter((s) => slotAllowed(s, now, cfg))
        .sort((a, b) => a.getTime() - b.getTime());
    },
    async create(e) {
      const { name, email, phoneE164 } = e.attendee;
      const body = {
        start: e.start.toISOString(),
        eventTypeId: cfg.calEventTypeId,
        attendee: {
          name,
          timeZone: "America/Sao_Paulo",
          language: "pt-BR",
          ...(email ? { email } : {}),
          ...(phoneE164 ? { phoneNumber: phoneE164 } : {}),
        },
        metadata: { callId: e.callId },
      };
      return toEvent(parse(calBooking, await api("POST", "/bookings", BOOKINGS, body), CAL));
    },
    async move(uid, start) {
      const answer = await api("POST", `/bookings/${encodeURIComponent(uid)}/reschedule`, BOOKINGS, {
        start: start.toISOString(),
        reschedulingReason: "Pedido pelo WhatsApp",
      });
      return toEvent(parse(calBooking, answer, CAL));
    },
    get: (uid) => get(uid),
    async remove(uid) {
      const answer = await api("POST", `/bookings/${encodeURIComponent(uid)}/cancel`, BOOKINGS, {
        cancellationReason: "Cancelado",
      });
      // 400: already cancelled, or in the past.
      if (answer.status >= 300 && ![400, 404].includes(answer.status)) {
        throw new CalendarError(false, `${CAL} answered HTTP ${answer.status}`);
      }
    },
  };
}

/** Queue the removal of an event. The lead it was for may be deleted in the same transaction. */
export async function queueCalendarRemoval(tx: DbOrTx, provider: BookingProvider, externalId: string) {
  const job = await enqueue(tx, null, {
    kind: "calendar_remove",
    key: `calendar_remove:${externalId}`,
    payload: { provider, externalId },
    maxAttempts: 10,
  });
  return job.id;
}
