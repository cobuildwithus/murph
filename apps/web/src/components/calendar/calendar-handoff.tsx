"use client";

import { useEffect } from "react";

import { LINK_PAGE_PILL_CLASS } from "@/src/components/link-page/link-page-shell";

export function CalendarHandoff({
  autoOpen,
  downloadHref,
  eventUid,
  payload,
}: {
  autoOpen: boolean;
  downloadHref: string;
  eventUid: string;
  payload: string;
}) {
  useEffect(() => {
    if (!autoOpen) {
      return;
    }
    try {
      const storage = window.sessionStorage;
      const key = `murph-calendar-uid:${eventUid}`;
      // Migrate this tab's prior marker when the same event is revisited.
      const legacyKey = `murph-calendar-opened:${payload}`;
      const previouslyOpened = storage.getItem(legacyKey) === "1";
      storage.removeItem(legacyKey);
      if (storage.getItem(key) === "1") {
        return;
      }
      storage.setItem(key, "1");
      if (previouslyOpened) {
        return;
      }
    } catch {
      // Without a durable guard, leave the download to the visible link.
      return;
    }
    window.location.assign(downloadHref);
  }, [autoOpen, downloadHref, eventUid, payload]);

  return (
    <a className={LINK_PAGE_PILL_CLASS} href={downloadHref}>
      Add to Calendar
    </a>
  );
}
