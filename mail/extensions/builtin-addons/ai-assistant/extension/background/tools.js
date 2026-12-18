/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Tools the local model can call. kind: "read" (no side effects),
// "draft" (opens a window for the user, never sends) or "write" (changes
// data: the user confirms in the chat unless disabled in the options).

import {
  addTags,
  allFolders,
  ensureTag,
  findContacts,
  findIcs,
  headerContext,
  inboxFolderIds,
  insertIntoCompose,
  queryMessages,
  readMessage,
  summarizeHeader,
} from "./mail.js";
import { findConflicts, findFreeSlots, localIso, parseLocal } from "./util.js";

const daysAgo = n => new Date(Date.now() - n * 86400000);
const fmt = iso => String(iso || "").replace("T", " ").slice(0, 16);

function compactEvent(e) {
  const out = {
    id: e.id,
    calendar_id: e.calendarId,
    calendario: e.calendarName,
    titolo: e.title,
    inizio: e.allDay ? e.start : fmt(e.start),
    fine: e.allDay ? e.end : fmt(e.end),
  };
  if (e.allDay) {
    out.tutto_il_giorno = true;
  }
  if (e.location) {
    out.luogo = e.location;
  }
  if (e.attendees?.length) {
    out.partecipanti = e.attendees.map(a => a.name || a.email).slice(0, 8);
  }
  if (e.status == "CANCELLED") {
    out.annullato = true;
  }
  return out;
}

function asEmails(list) {
  return (Array.isArray(list) ? list : list ? [list] : []).map(String).map(s => s.trim()).filter(Boolean);
}

function requireEmails(list, field) {
  const bad = list.filter(a => !/@/.test(a));
  if (bad.length) {
    throw new Error(
      `${field}: "${bad.join('", "')}" non sono indirizzi email. Usa prima find_contact per trovarli.`
    );
  }
  return list;
}

/**
 * @param {object} ctx
 * @param {Function} ctx.getSettings
 * @param {Function} ctx.getCurrentMessageIds  ids of the message(s) the user is looking at
 */
export function buildTools(ctx) {
  const settings = () => ctx.getSettings();

  return [
    // ----------------------------------------------------------------- mail
    {
      name: "get_overview",
      label: "Panoramica posta e agenda",
      kind: "read",
      description:
        "Quick overview for a briefing: unread emails in the inboxes (recent days) and calendar events for today and tomorrow. Use it first for questions like 'what's new', 'daily briefing', 'what should I do today'.",
      parameters: {
        type: "object",
        properties: {
          days_back: { type: "integer", description: "How many days of unread mail (default 3)" },
        },
      },
      async run({ days_back = 3 }) {
        const hctx = await headerContext();
        const folderId = await inboxFolderIds();
        const unread = folderId.length
          ? await queryMessages({ folderId, unread: true, fromDate: daysAgo(days_back) }, 25)
          : [];
        const start = new Date();
        start.setHours(0, 0, 0, 0);
        const end = new Date(start);
        end.setDate(end.getDate() + 2);
        let events = [];
        try {
          events = await messenger.aiCalendar.getEvents(localIso(start), localIso(end));
        } catch (e) {
          events = [{ error: e.message }];
        }
        return {
          email_non_lette: unread.map(m => summarizeHeader(m, hctx)),
          eventi_oggi_e_domani: events.map(e => (e.error ? e : compactEvent(e))),
        };
      },
    },
    {
      name: "search_emails",
      label: "Cerco nella posta",
      kind: "read",
      description:
        "Search emails in all accounts. Returns id, date, sender, subject, read state, tags. Combine filters as needed.",
      parameters: {
        type: "object",
        properties: {
          text: { type: "string", description: "Words to search in subject, sender and body" },
          from: { type: "string", description: "Sender name or address" },
          subject: { type: "string", description: "Words in the subject" },
          unread_only: { type: "boolean" },
          flagged_only: { type: "boolean" },
          inbox_only: { type: "boolean", description: "Search only inbox folders" },
          days_back: { type: "integer", description: "Only the last N days (default 30)" },
          limit: { type: "integer", description: "Max results (default 15, max 40)" },
        },
      },
      async run(a) {
        const q = { fromDate: daysAgo(a.days_back || 30) };
        if (a.text) {
          q.fullText = a.text;
        }
        if (a.from) {
          q.author = a.from;
        }
        if (a.subject) {
          q.subject = a.subject;
        }
        if (a.unread_only) {
          q.unread = true;
        }
        if (a.flagged_only) {
          q.flagged = true;
        }
        if (a.inbox_only) {
          const inboxes = await inboxFolderIds();
          if (!inboxes.length) {
            return { risultati: [], totale: 0, nota: "Nessuna cartella Posta in arrivo trovata." };
          }
          q.folderId = inboxes;
        }
        const hctx = await headerContext();
        const msgs = await queryMessages(q, Math.min(a.limit || 15, 40));
        return { risultati: msgs.map(m => summarizeHeader(m, hctx)), totale: msgs.length };
      },
    },
    {
      name: "read_email",
      label: "Leggo l'email",
      kind: "read",
      description: "Read the full content of an email (headers, body text, attachment names) by id.",
      parameters: {
        type: "object",
        properties: { id: { type: "integer", description: "Email id from other tools" } },
        required: ["id"],
      },
      async run({ id }) {
        return readMessage(Number(id), (await settings()).maxBodyChars);
      },
    },
    {
      name: "get_current_email",
      label: "Leggo l'email aperta",
      kind: "read",
      description:
        "Read the email(s) the user is currently looking at / has selected in Thunderbird. Use it when the user says 'this email', 'questa email', 'quella aperta'.",
      parameters: { type: "object", properties: {} },
      async run() {
        const ids = await ctx.getCurrentMessageIds();
        if (!ids.length) {
          return { error: "Nessuna email selezionata in Thunderbird." };
        }
        const max = (await settings()).maxBodyChars;
        if (ids.length == 1) {
          return readMessage(ids[0], max);
        }
        const hctx = await headerContext();
        const headers = await Promise.all(ids.slice(0, 10).map(id => messenger.messages.get(id)));
        return { email_selezionate: headers.map(m => summarizeHeader(m, hctx)) };
      },
    },
    {
      name: "draft_reply",
      label: "Preparo la bozza di risposta",
      kind: "draft",
      description:
        "Open a reply window for an email with the given text already written. The user reviews and sends it: you cannot send emails. Write the complete reply text (greeting and closing), without the quoted original.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "integer", description: "Email id to reply to" },
          body: { type: "string", description: "Reply text" },
          reply_all: { type: "boolean", description: "Reply to all recipients" },
        },
        required: ["id", "body"],
      },
      async run({ id, body, reply_all }) {
        const tab = await messenger.compose.beginReply(
          Number(id),
          reply_all ? "replyToAll" : "replyToSender"
        );
        await insertIntoCompose(tab.id, body);
        return { ok: true, nota: "Bozza aperta: l'utente la rivede e la invia." };
      },
    },
    {
      name: "compose_email",
      label: "Preparo una nuova email",
      kind: "draft",
      description:
        "Open a new email window with recipients, subject and text pre-filled. The user reviews and sends it.",
      parameters: {
        type: "object",
        properties: {
          to: { type: "array", items: { type: "string" }, description: "Recipient email addresses" },
          cc: { type: "array", items: { type: "string" } },
          subject: { type: "string" },
          body: { type: "string" },
        },
        required: ["to", "subject", "body"],
      },
      async run({ to, cc, subject, body }) {
        const tab = await messenger.compose.beginNew({
          to: requireEmails(asEmails(to), "to"),
          cc: requireEmails(asEmails(cc), "cc"),
          subject,
        });
        await insertIntoCompose(tab.id, body);
        return { ok: true, nota: "Email aperta in composizione: l'utente la rivede e la invia." };
      },
    },
    {
      name: "tag_email",
      label: "Applico etichette",
      kind: "read-write",
      description:
        "Add tags to an email. Use AI categories (urgente, da_rispondere, riunione, informativo, newsletter) or any tag name.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "integer" },
          tags: { type: "array", items: { type: "string" } },
        },
        required: ["id", "tags"],
      },
      async run({ id, tags }) {
        const keys = [];
        for (const t of asEmails(tags)) {
          keys.push(await ensureTag(t));
        }
        return { ok: true, tags: await addTags(Number(id), keys) };
      },
    },
    {
      name: "mark_email",
      label: "Aggiorno lo stato dell'email",
      kind: "read-write",
      description: "Mark an email as read/unread and/or flagged (starred).",
      parameters: {
        type: "object",
        properties: {
          id: { type: "integer" },
          read: { type: "boolean" },
          flagged: { type: "boolean" },
        },
        required: ["id"],
      },
      async run({ id, read, flagged }) {
        const props = {};
        if (typeof read == "boolean") {
          props.read = read;
        }
        if (typeof flagged == "boolean") {
          props.flagged = flagged;
        }
        await messenger.messages.update(Number(id), props);
        return { ok: true };
      },
    },
    {
      name: "move_email",
      label: "Sposto l'email",
      kind: "write",
      description: "Move an email to a folder (by folder name, e.g. 'Fatture', 'Progetti/Cliente X').",
      parameters: {
        type: "object",
        properties: {
          id: { type: "integer" },
          folder: { type: "string", description: "Destination folder name or path" },
        },
        required: ["id", "folder"],
      },
      describe: ({ id, folder }) => `Spostare l'email #${id} nella cartella "${folder}"`,
      async run({ id, folder }) {
        const msg = await messenger.messages.get(Number(id));
        const wanted = String(folder).toLowerCase().replace(/^\/+/, "");
        const folders = await allFolders();
        const score = f => {
          const name = f.name.toLowerCase();
          const path = (f.path || "").toLowerCase().replace(/^\/+/, "");
          let s = 0;
          if (path == wanted || name == wanted) {
            s += 10;
          } else if (path.endsWith("/" + wanted) || name.includes(wanted)) {
            s += 5;
          } else {
            return 0;
          }
          if (f.accountId == msg.folder?.accountId) {
            s += 2;
          }
          return s;
        };
        const best = folders.map(f => [score(f), f]).filter(([s]) => s > 0).sort((a, b) => b[0] - a[0])[0];
        if (!best) {
          return { error: `Cartella "${folder}" non trovata.`, cartelle_disponibili: folders.slice(0, 40).map(f => f.path) };
        }
        await messenger.messages.move([Number(id)], best[1].id);
        return { ok: true, cartella: best[1].path };
      },
    },
    {
      name: "archive_email",
      label: "Archivio l'email",
      kind: "write",
      description: "Archive emails (Thunderbird's Archive action).",
      parameters: {
        type: "object",
        properties: { ids: { type: "array", items: { type: "integer" } } },
        required: ["ids"],
      },
      describe: ({ ids }) => `Archiviare ${asEmails(ids).length} email (${asEmails(ids).map(i => "#" + i).join(", ")})`,
      async run({ ids }) {
        await messenger.messages.archive(asEmails(ids).map(Number));
        return { ok: true };
      },
    },
    {
      name: "find_contact",
      label: "Cerco il contatto",
      kind: "read",
      description:
        "Find email addresses of a person by name, searching address books and past emails.",
      parameters: {
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
      },
      async run({ name }) {
        const contatti = await findContacts(name);
        return contatti.length ? { contatti } : { contatti: [], nota: "Nessun contatto trovato: chiedi l'indirizzo all'utente." };
      },
    },

    // ------------------------------------------------------------- calendar
    {
      name: "list_calendars",
      label: "Leggo i calendari",
      kind: "read",
      description: "List the calendars configured in Thunderbird (e.g. Google Calendar via CalDAV, local).",
      parameters: { type: "object", properties: {} },
      async run() {
        const cals = await messenger.aiCalendar.getCalendars();
        const def = (await settings()).defaultCalendarId;
        return cals.map(c => ({
          id: c.id,
          nome: c.name,
          tipo: c.type,
          scrivibile: c.writable,
          google: c.isGoogle,
          predefinito: c.id == def || undefined,
        }));
      },
    },
    {
      name: "list_events",
      label: "Leggo il calendario",
      kind: "read",
      description: "List calendar events between two dates (default: next 7 days).",
      parameters: {
        type: "object",
        properties: {
          start: { type: "string", description: "YYYY-MM-DD or YYYY-MM-DDTHH:MM (default now)" },
          end: { type: "string", description: "YYYY-MM-DD or YYYY-MM-DDTHH:MM (default start + 7 days)" },
          text: { type: "string", description: "Only events whose title/location contains this text" },
        },
      },
      async run({ start, end, text }) {
        const s = start ? parseLocal(start) : new Date();
        let e = end ? parseLocal(end) : new Date(s.getTime() + 7 * 86400000);
        if (end && /^\d{4}-\d{2}-\d{2}$/.test(end.trim())) {
          e = new Date(e.getTime() + 86400000); // end date inclusive
        }
        let events = await messenger.aiCalendar.getEvents(localIso(s), localIso(e));
        if (text) {
          const t = text.toLowerCase();
          events = events.filter(ev => `${ev.title} ${ev.location}`.toLowerCase().includes(t));
        }
        return { eventi: events.slice(0, 60).map(compactEvent), totale: events.length };
      },
    },
    {
      name: "find_free_slots",
      label: "Cerco spazi liberi in agenda",
      kind: "read",
      description: "Find free time slots in working hours for a meeting of a given duration.",
      parameters: {
        type: "object",
        properties: {
          from_date: { type: "string", description: "YYYY-MM-DD (default today)" },
          to_date: { type: "string", description: "YYYY-MM-DD (default from_date + 5 days)" },
          duration_minutes: { type: "integer", description: "Default 60" },
          include_weekends: { type: "boolean" },
        },
      },
      async run({ from_date, to_date, duration_minutes, include_weekends }) {
        const s = await settings();
        const from = from_date ? parseLocal(from_date) : new Date();
        const to = to_date ? parseLocal(to_date) : new Date(from.getTime() + 5 * 86400000);
        to.setHours(23, 59, 0, 0);
        const events = await messenger.aiCalendar.getEvents(localIso(from), localIso(to));
        const slots = findFreeSlots(events, {
          from,
          to,
          durationMin: duration_minutes || s.defaultMeetingMinutes,
          workStart: s.workdayStart,
          workEnd: s.workdayEnd,
          includeWeekends: !!include_weekends,
        });
        return { slot_liberi: slots.map(x => ({ inizio: fmt(x.start), fine: fmt(x.end) })) };
      },
    },
    {
      name: "create_event",
      label: "Creo l'evento",
      kind: "write",
      description:
        "Create a calendar event / appointment / meeting. With attendees, Thunderbird's event editor opens pre-filled so the user can check it and send the invitations. Without attendees the event is saved directly (it syncs to Google Calendar / phone if the calendar is a synced one).",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string" },
          start: { type: "string", description: "YYYY-MM-DDTHH:MM, or YYYY-MM-DD for all-day" },
          end: { type: "string", description: "YYYY-MM-DDTHH:MM (default start + default duration)" },
          all_day: { type: "boolean" },
          location: { type: "string", description: "Place or video call link" },
          description: { type: "string" },
          attendees: { type: "array", items: { type: "string" }, description: "Attendee email addresses" },
          calendar_id: { type: "string", description: "Calendar id from list_calendars (optional)" },
          reminder_minutes: { type: "integer" },
        },
        required: ["title", "start"],
      },
      needsConfirm: args => !asEmails(args.attendees).length, // the editor is the confirmation
      describe: a =>
        `Creare l'evento "${a.title}" — ${fmt(a.start)}${a.end ? " → " + fmt(a.end) : ""}` +
        (a.location ? ` @ ${a.location}` : ""),
      async run(a) {
        const s = await settings();
        const attendees = requireEmails(asEmails(a.attendees), "attendees");
        const allDay = !!a.all_day || /^\d{4}-\d{2}-\d{2}$/.test(String(a.start).trim());
        const startD = parseLocal(a.start);
        const endD = a.end
          ? parseLocal(a.end)
          : new Date(startD.getTime() + (allDay ? 86400000 : s.defaultMeetingMinutes * 60000));
        const props = {
          title: a.title,
          start: allDay ? String(a.start).slice(0, 10) : localIso(startD),
          end: allDay ? (a.end ? String(a.end).slice(0, 10) : undefined) : localIso(endD),
          allDay,
          location: a.location,
          description: a.description,
          attendees,
          calendarId: a.calendar_id || s.defaultCalendarId || undefined,
          reminderMinutes: a.reminder_minutes ?? s.reminderMinutes,
        };
        let conflicts = [];
        if (!allDay) {
          const around = await messenger.aiCalendar.getEvents(localIso(startD), localIso(endD));
          conflicts = findConflicts(around, startD, endD).map(compactEvent);
        }
        if (attendees.length) {
          const r = await messenger.aiCalendar.openEventEditor(props);
          return {
            editor_aperto: true,
            calendario: r.calendarName,
            nota: "L'utente controlla l'evento nell'editor e salva: Thunderbird invierà gli inviti.",
            conflitti: conflicts,
          };
        }
        const ev = await messenger.aiCalendar.createEvent(props);
        return { creato: compactEvent(ev), conflitti: conflicts };
      },
    },
    {
      name: "delete_event",
      label: "Elimino l'evento",
      kind: "write",
      description: "Delete a calendar event (ids from list_events).",
      parameters: {
        type: "object",
        properties: {
          calendar_id: { type: "string" },
          event_id: { type: "string" },
          title: { type: "string", description: "Event title, shown to the user for confirmation" },
        },
        required: ["calendar_id", "event_id"],
      },
      describe: a => `Eliminare l'evento "${a.title || a.event_id}" dal calendario`,
      async run({ calendar_id, event_id }) {
        return messenger.aiCalendar.deleteEvent(calendar_id, event_id);
      },
    },
    {
      name: "get_email_invitation",
      label: "Leggo l'invito",
      kind: "read",
      description:
        "Read a meeting invitation (.ics) contained in an email and check conflicts with the user's calendar.",
      parameters: {
        type: "object",
        properties: { id: { type: "integer" } },
        required: ["id"],
      },
      async run({ id }) {
        const ics = await findIcs(Number(id));
        if (!ics) {
          return { invito: null, nota: "Nessun invito di calendario in questa email." };
        }
        const parsed = await messenger.aiCalendar.parseICS(ics);
        const out = [];
        for (const ev of parsed.events) {
          let conflicts = [];
          if (!ev.allDay && ev.start && ev.end) {
            const around = await messenger.aiCalendar.getEvents(ev.start, ev.end);
            conflicts = findConflicts(
              around.filter(x => x.id != ev.id),
              ev.start,
              ev.end
            ).map(compactEvent);
          }
          out.push({ ...compactEvent(ev), organizzatore: ev.organizer, descrizione: ev.description, conflitti: conflicts });
        }
        return {
          metodo: parsed.method,
          eventi: out,
          nota: "Per accettare/rifiutare l'utente può usare i pulsanti dell'invito in Thunderbird.",
        };
      },
    },
  ];
}
