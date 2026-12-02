import { Buffer } from "node:buffer";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import {
  buildCalendarEventUrl,
  CALENDAR_LINK_URL_PREFIX,
  calendarEventV1Bounds,
} from "@murphai/contracts";

import {
  CalendarEventPage,
  CalendarLinkUnavailable,
} from "../src/components/calendar/calendar-event-page";
import { buildICalendar, calendarEventUid } from "../src/lib/calendar-event";
import { createMemoryStorage, renderClientComponent } from "./render-client-component";

const EVENT = {
  title: "Care, appointment; follow-up",
  startsAt: "2026-10-14T14:30:00-04:00",
  endsAt: "2026-10-14T15:15:00-04:00",
  location: "Downtown Clinic",
  notes: "Bring the current medication list.\nAsk about café options. ".repeat(3).trim(),
} as const;

describe("calendar link Web experience", () => {
  it("renders the event, honest confirmation copy, and one calendar action", () => {
    const url = buildCalendarEventUrl(EVENT);
    const payload = url.slice(CALENDAR_LINK_URL_PREFIX.length);
    const markup = renderToStaticMarkup(
      <CalendarEventPage
        autoOpen={false}
        downloadHref={`/calendar/${payload}/appointment.ics`}
        event={EVENT}
        payload={payload}
      />,
    );

    expect(markup).toContain("Care, appointment; follow-up.");
    expect(markup).toContain('aria-label="Wednesday, October 14, 2026"');
    expect(markup).toContain(">Wednesday<");
    expect(markup).toContain(">OCT<");
    expect(markup).toContain(">14<");
    expect(markup).toContain("2:30–3:15 PM");
    expect(markup).toContain("UTC−04:00");
    expect(markup).toContain(
      "Your calendar app will ask you to confirm before anything is added.",
    );
    expect(markup.match(/Add to Calendar/gu)).toHaveLength(1);
    expect(markup).toContain(`/calendar/${payload}/appointment.ics`);
  });

  it("opens each event once per tab and stores only the iCalendar UID", async () => {
    const storage = createMemoryStorage();
    const payload = buildCalendarEventUrl(EVENT).slice(CALENDAR_LINK_URL_PREFIX.length);
    const href = `/calendar/${payload}/appointment.ics`;
    const page = <CalendarEventPage downloadHref={href} event={EVENT} payload={payload} />;
    const options = {
      location: { href: buildCalendarEventUrl(EVENT) },
      requireButton: false,
      sessionStorage: storage,
    } as const;
    const first = await renderClientComponent(page, options);
    try {
      expect(first.assign).toHaveBeenCalledExactlyOnceWith(href);
      expect(storage.length).toBe(1);
      expect(storage.key(0)).toMatch(/^murph-calendar-uid:[0-9a-f]{64}$/u);
      expect(storage.getItem(`murph-calendar-uid:${calendarEventUid(EVENT)}`)).toBe("1");
    } finally {
      await first.cleanup();
    }

    for (const migrateLegacyMarker of [false, true]) {
      if (migrateLegacyMarker) {
        storage.clear();
        storage.setItem(`murph-calendar-opened:${payload}`, "1");
      }
      const revisit = await renderClientComponent(page, options);
      try {
        expect(revisit.assign).not.toHaveBeenCalled();
        expect(storage.length).toBe(1);
        expect(storage.getItem(`murph-calendar-uid:${calendarEventUid(EVENT)}`)).toBe("1");
      } finally {
        await revisit.cleanup();
      }
    }
  });

  it("keeps manual download available when the browser rejects storage", async () => {
    const storage = createMemoryStorage();
    vi.spyOn(storage, "setItem").mockImplementation(() => { throw new Error("Storage unavailable"); });
    const payload = buildCalendarEventUrl(EVENT).slice(CALENDAR_LINK_URL_PREFIX.length);
    const href = `/calendar/${payload}/appointment.ics`;
    const rendered = await renderClientComponent(
      <CalendarEventPage downloadHref={href} event={EVENT} payload={payload} />,
      { location: { href: buildCalendarEventUrl(EVENT) }, requireButton: false, sessionStorage: storage },
    );
    try {
      expect(rendered.assign).not.toHaveBeenCalled();
      expect(rendered.container.querySelector(`a[href="${href}"]`)).not.toBeNull();
    } finally {
      await rendered.cleanup();
    }
  });

  it("wraps contract-valid unbroken event text on narrow screens", () => {
    const event = {
      ...EVENT,
      title: "T".repeat(calendarEventV1Bounds.title),
      location: "L".repeat(calendarEventV1Bounds.location),
      notes: "N".repeat(calendarEventV1Bounds.notes),
    };
    const url = buildCalendarEventUrl(event);
    const payload = url.slice(CALENDAR_LINK_URL_PREFIX.length);
    const markup = renderToStaticMarkup(
      <CalendarEventPage
        autoOpen={false}
        downloadHref={`/calendar/${payload}/appointment.ics`}
        event={event}
        payload={payload}
      />,
    );

    expect(markup).toMatch(
      new RegExp(`class="[^"]*break-words[^"]*"[^>]*>${event.title}\\.`, "u"),
    );
    expect(markup).toMatch(
      new RegExp(`class="[^"]*\\[overflow-wrap:anywhere\\][^"]*">${event.location}`, "u"),
    );
    expect(markup).toMatch(
      new RegExp(`class="[^"]*\\[overflow-wrap:anywhere\\][^"]*">${event.notes}`, "u"),
    );
    expect(markup).toContain("min-w-0");
  });

  it("renders a direct recovery state without exposing parser details", () => {
    const markup = renderToStaticMarkup(<CalendarLinkUnavailable />);
    expect(markup).toContain("This invite can’t be opened.");
    expect(markup).toContain("Ask Murph to make a fresh calendar link.");
    expect(markup).toContain('href="sms:"');
    expect(markup).not.toContain("payload");
  });

  it("emits UTC iCalendar with escaped text, CRLF, and UTF-8 line folding", () => {
    const calendar = buildICalendar(EVENT, new Date("2026-08-28T18:00:00.000Z"));
    const lines = calendar.split("\r\n");

    expect(calendar).toContain("DTSTAMP:20260828T180000Z\r\n");
    expect(calendar).toContain("DTSTART:20261014T183000Z\r\n");
    expect(calendar).toContain("DTEND:20261014T191500Z\r\n");
    expect(calendar).toContain("SUMMARY:Care\\, appointment\\; follow-up\r\n");
    expect(calendar).toContain("Ask about café options.");
    expect(calendar).not.toMatch(/(^|[^\r])\n/u);
    expect(lines.every((line) => Buffer.byteLength(line, "utf8") <= 75)).toBe(true);
    expect(calendar.endsWith("END:VCALENDAR\r\n")).toBe(true);
  });

  it("serves the calendar resource with private import headers", async () => {
    const url = buildCalendarEventUrl(EVENT);
    const payload = url.slice(CALENDAR_LINK_URL_PREFIX.length);
    const { GET } = await import(
      "../app/calendar/[payload]/appointment.ics/route"
    );
    const response = await GET(new Request(`${url}/appointment.ics`), {
      params: Promise.resolve({ payload }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "text/calendar; charset=utf-8",
    );
    expect(response.headers.get("content-disposition")).toBe(
      'inline; filename="appointment.ics"',
    );
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.text()).toContain("BEGIN:VEVENT\r\n");
  });

  it("returns a plain 404 for an invalid calendar resource", async () => {
    const { GET } = await import(
      "../app/calendar/[payload]/appointment.ics/route"
    );
    const response = await GET(
      new Request("https://www.withmurph.ai/calendar/nope/appointment.ics"),
      { params: Promise.resolve({ payload: "nope" }) },
    );

    expect(response.status).toBe(404);
    expect(await response.text()).toBe("Calendar invite not found.");
  });
});
