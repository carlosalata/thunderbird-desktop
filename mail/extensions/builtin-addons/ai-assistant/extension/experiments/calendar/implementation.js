/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/* Experiment API "aiCalendar": gives the extension privileged access to the
 * Thunderbird calendar (Lightning), which has no official WebExtension API yet.
 * Everything runs inside Thunderbird: CalDAV calendars (e.g. Google Calendar)
 * are synced by Thunderbird itself. */

"use strict";

/* global ChromeUtils, Services, Ci, Cc */

var { ExtensionCommon } = ChromeUtils.importESModule(
  "resource://gre/modules/ExtensionCommon.sys.mjs"
);
var { ExtensionUtils } = ChromeUtils.importESModule(
  "resource://gre/modules/ExtensionUtils.sys.mjs"
);

this.aiCalendar = class extends ExtensionCommon.ExtensionAPI {
  getAPI(context) {
    const { ExtensionError } = ExtensionUtils;
    const { cal } = ChromeUtils.importESModule(
      "resource:///modules/calendar/calUtils.sys.mjs"
    );
    const { CalEvent } = ChromeUtils.importESModule("resource:///modules/CalEvent.sys.mjs");
    const { CalAttendee } = ChromeUtils.importESModule(
      "resource:///modules/CalAttendee.sys.mjs"
    );
    const { CalAlarm } = ChromeUtils.importESModule("resource:///modules/CalAlarm.sys.mjs");

    const pad = n => String(n).padStart(2, "0");
    const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

    /** ISO string (local time, with or without offset) -> calIDateTime. */
    function toCalDateTime(value, allDay = false) {
      if (!value || typeof value != "string") {
        throw new ExtensionError(`Data non valida: ${value}`);
      }
      const v = value.trim();
      if (allDay || DATE_ONLY.test(v)) {
        const [y, m, d] = v.slice(0, 10).split("-").map(Number);
        const dt = cal.createDateTime();
        dt.resetTo(y, m - 1, d, 0, 0, 0, cal.dtz.floating);
        dt.isDate = true;
        return dt;
      }
      // Without an explicit offset, JS parses "YYYY-MM-DDTHH:MM" as local time.
      const js = new Date(v);
      if (isNaN(js.getTime())) {
        throw new ExtensionError(`Data non valida: ${value}`);
      }
      return cal.dtz.jsDateToDateTime(js, cal.dtz.defaultTimezone);
    }

    /** calIDateTime -> "YYYY-MM-DD" (all day) or local ISO with offset. */
    function fromCalDateTime(dt) {
      if (!dt) {
        return null;
      }
      if (dt.isDate) {
        return `${dt.year}-${pad(dt.month + 1)}-${pad(dt.day)}`;
      }
      const js = cal.dtz.dateTimeToJsDate(dt);
      const off = -js.getTimezoneOffset();
      const sign = off >= 0 ? "+" : "-";
      return (
        `${js.getFullYear()}-${pad(js.getMonth() + 1)}-${pad(js.getDate())}` +
        `T${pad(js.getHours())}:${pad(js.getMinutes())}:00` +
        `${sign}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`
      );
    }

    const stripMailto = id => (id || "").replace(/^mailto:/i, "");

    function serializeCalendar(c) {
      let uri = "";
      try {
        uri = c.uri?.spec || "";
      } catch (e) {}
      return {
        id: c.id,
        name: c.name,
        type: c.type,
        readOnly: !!c.readOnly,
        disabled: !!c.getProperty("disabled"),
        color: c.getProperty("color") || "",
        isGoogle: /google\.com|googleusercontent\.com/i.test(uri),
        isNetwork: c.type == "caldav" || c.type == "ics" || /^https?:/i.test(uri),
      };
    }

    function serializeEvent(item, calendar) {
      let attendees = [];
      try {
        attendees = item.getAttendees().map(a => ({
          email: stripMailto(a.id),
          name: a.commonName || "",
          status: a.participationStatus || "",
        }));
      } catch (e) {}
      const description = item.getProperty("DESCRIPTION") || "";
      return {
        id: item.id,
        recurrenceId: item.recurrenceId ? fromCalDateTime(item.recurrenceId) : null,
        calendarId: calendar?.id || item.calendar?.id || null,
        calendarName: calendar?.name || item.calendar?.name || null,
        title: item.title || "",
        start: fromCalDateTime(item.startDate),
        end: fromCalDateTime(item.endDate),
        allDay: !!item.startDate?.isDate,
        location: item.getProperty("LOCATION") || "",
        description: description.length > 600 ? description.slice(0, 600) + "…" : description,
        status: item.status || "",
        organizer: item.organizer
          ? { email: stripMailto(item.organizer.id), name: item.organizer.commonName || "" }
          : null,
        attendees,
      };
    }

    function isWritable(c) {
      if (c.readOnly || c.getProperty("disabled")) {
        return false;
      }
      try {
        return cal.acl.isCalendarWritable(c);
      } catch (e) {
        return true;
      }
    }

    function pickCalendar(calendarId) {
      if (calendarId) {
        const c = cal.manager.getCalendarById(calendarId);
        if (!c) {
          throw new ExtensionError(`Calendario non trovato: ${calendarId}`);
        }
        return c;
      }
      const all = cal.manager.getCalendars();
      const writable = all.filter(isWritable);
      if (!writable.length) {
        // New profiles have only the local "Home" calendar, created disabled:
        // enable it rather than failing.
        const home = all.find(c => c.type == "storage" && c.getProperty("disabled") && !c.readOnly);
        if (home) {
          home.setProperty("disabled", false);
          return home;
        }
        throw new ExtensionError("Nessun calendario scrivibile configurato in Thunderbird.");
      }
      // Prefer a network (synced) calendar, so the event reaches the phone.
      return writable.find(c => serializeCalendar(c).isNetwork) || writable[0];
    }

    /** Build a calIEvent from plain props. */
    function buildEvent(props, { withAttendees }) {
      const event = new CalEvent();
      const allDay = !!props.allDay || DATE_ONLY.test(props.start || "");
      event.title = props.title || "Nuovo evento";
      event.startDate = toCalDateTime(props.start, allDay);
      if (props.end) {
        event.endDate = toCalDateTime(props.end, allDay);
      } else {
        const end = event.startDate.clone();
        if (allDay) {
          end.day += 1;
        } else {
          end.minute += Number(props.durationMinutes) || 60;
        }
        event.endDate = end;
      }
      if (allDay && event.endDate.compare(event.startDate) <= 0) {
        const end = event.startDate.clone();
        end.day += 1;
        event.endDate = end;
      }
      if (!allDay && event.endDate.compare(event.startDate) <= 0) {
        throw new ExtensionError("La fine dell'evento deve essere successiva all'inizio.");
      }
      if (props.location) {
        event.setProperty("LOCATION", String(props.location));
      }
      let description = props.description ? String(props.description) : "";
      const attendees = (props.attendees || [])
        .map(a => (typeof a == "string" ? { email: a } : a))
        .filter(a => a && a.email && /@/.test(a.email));
      if (withAttendees) {
        for (const a of attendees) {
          const att = new CalAttendee();
          att.id = "mailto:" + a.email.trim();
          if (a.name) {
            att.commonName = a.name;
          }
          att.role = "REQ-PARTICIPANT";
          att.participationStatus = "NEEDS-ACTION";
          att.rsvp = "TRUE";
          att.userType = "INDIVIDUAL";
          event.addAttendee(att);
        }
      } else if (attendees.length) {
        // Direct creation never sends invitations: keep the names as a note.
        description +=
          (description ? "\n\n" : "") +
          "Partecipanti: " +
          attendees.map(a => (a.name ? `${a.name} <${a.email}>` : a.email)).join(", ");
      }
      if (description) {
        event.setProperty("DESCRIPTION", description);
      }
      const reminder = Number(props.reminderMinutes);
      if (reminder > 0) {
        const alarm = new CalAlarm();
        alarm.related = Ci.calIAlarm.ALARM_RELATED_START;
        const offset = cal.createDuration();
        offset.inSeconds = -reminder * 60;
        offset.normalize();
        alarm.offset = offset;
        alarm.action = "DISPLAY";
        event.addAlarm(alarm);
      }
      return event;
    }

    function mainWindow() {
      const win = Services.wm.getMostRecentWindow("mail:3pane");
      if (!win) {
        throw new ExtensionError("Finestra principale di Thunderbird non disponibile.");
      }
      return win;
    }

    return {
      aiCalendar: {
        async getCalendars() {
          return cal.manager.getCalendars().map(c => ({
            ...serializeCalendar(c),
            writable: isWritable(c),
          }));
        },

        async getEvents(rangeStart, rangeEnd, calendarIds) {
          const start = toCalDateTime(rangeStart);
          const end = toCalDateTime(rangeEnd);
          const filter =
            Ci.calICalendar.ITEM_FILTER_TYPE_EVENT | Ci.calICalendar.ITEM_FILTER_CLASS_OCCURRENCES;
          const events = [];
          for (const c of cal.manager.getCalendars()) {
            if (c.getProperty("disabled")) {
              continue;
            }
            if (calendarIds?.length && !calendarIds.includes(c.id)) {
              continue;
            }
            try {
              const items = await c.getItemsAsArray(filter, 0, start, end);
              for (const item of items) {
                events.push(serializeEvent(item, c));
              }
            } catch (e) {
              console.warn(`aiCalendar: lettura calendario "${c.name}" fallita`, e);
            }
          }
          events.sort((a, b) => String(a.start).localeCompare(String(b.start)));
          return events;
        },

        async createEvent(props) {
          const calendar = pickCalendar(props.calendarId);
          if (!isWritable(calendar)) {
            throw new ExtensionError(`Il calendario "${calendar.name}" è di sola lettura.`);
          }
          const event = buildEvent(props, { withAttendees: false });
          const added = await calendar.addItem(event);
          return serializeEvent(added || event, calendar);
        },

        async openEventEditor(props) {
          const calendar = pickCalendar(props.calendarId);
          const event = buildEvent(props, { withAttendees: true });
          event.calendar = calendar;
          const win = mainWindow();
          if (typeof win.createEventWithDialog != "function") {
            throw new ExtensionError("Editor eventi non disponibile in questa versione.");
          }
          win.createEventWithDialog(calendar, null, null, null, event);
          return { opened: true, calendarId: calendar.id, calendarName: calendar.name };
        },

        async deleteEvent(calendarId, eventId) {
          const calendar = cal.manager.getCalendarById(calendarId);
          if (!calendar) {
            throw new ExtensionError(`Calendario non trovato: ${calendarId}`);
          }
          const item = await calendar.getItem(eventId);
          if (!item) {
            throw new ExtensionError(`Evento non trovato: ${eventId}`);
          }
          await calendar.deleteItem(item);
          return { deleted: true, title: item.title || "" };
        },

        async parseICS(icsText) {
          const parser = Cc["@mozilla.org/calendar/ics-parser;1"].createInstance(
            Ci.calIIcsParser
          );
          parser.parseString(icsText);
          const events = parser
            .getItems()
            .filter(i => i.isEvent())
            .map(i => serializeEvent(i, null));
          const method = (/^METHOD:(.+)$/im.exec(icsText) || [])[1]?.trim() || null;
          return { method, events };
        },

        async openCalendarTab() {
          const win = mainWindow();
          win.document.getElementById("tabmail")?.openTab("calendar");
          win.focus();
          return true;
        },
      },
    };
  }
};
