/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Pure helpers (no messenger API): usable from background, UI pages and Node tests.

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

export function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] == "#") {
      const code = e[1].toLowerCase() == "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

export function htmlToText(html) {
  const text = String(html || "")
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li[^>]*>/gi, "\n• ")
    .replace(/<\/(p|div|tr|h[1-6]|blockquote|table|ul|ol)>/gi, "\n")
    .replace(/<[^>]+>/g, "");
  return normalizeWhitespace(decodeEntities(text));
}

export function normalizeWhitespace(text) {
  return String(text || "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t ]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function clip(text, max) {
  text = String(text || "");
  return text.length > max ? text.slice(0, max) + "\n…(testo troncato)" : text;
}

export function escapeHtml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function textToHtml(text) {
  return String(text || "")
    .split(/\n{2,}/)
    .map(p => `<p>${escapeHtml(p).replace(/\n/g, "<br>")}</p>`)
    .join("");
}

/** "Mario Rossi <mario@x.it>" -> { name, email } */
export function parseAddress(raw) {
  const s = String(raw || "").trim();
  const m = /^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/.exec(s);
  if (m) {
    return { name: m[1].trim(), email: m[2].trim().toLowerCase() };
  }
  const e = /[^\s<>"]+@[^\s<>"]+/.exec(s);
  return { name: "", email: e ? e[0].toLowerCase() : "" };
}

const pad = n => String(n).padStart(2, "0");

export function localIso(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Parse "YYYY-MM-DD" or ISO date-time; date-only values become local midnight. */
export function parseLocal(value) {
  if (value instanceof Date) {
    return new Date(value);
  }
  const v = String(value || "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) {
    const [y, m, d] = v.split("-").map(Number);
    return new Date(y, m - 1, d);
  }
  const d = new Date(v);
  if (isNaN(d)) {
    throw new Error(`Data non valida: ${value}`);
  }
  return d;
}

function atTime(day, hhmm) {
  const [h, m] = String(hhmm).split(":").map(Number);
  const d = new Date(day);
  d.setHours(h || 0, m || 0, 0, 0);
  return d;
}

/**
 * Free slots of `durationMin` minutes within working hours.
 * events: [{start, end, allDay, status}] (ISO strings). All-day events do not block.
 */
export function findFreeSlots(
  events,
  { from, to, durationMin = 60, workStart = "09:00", workEnd = "18:00", maxSlots = 8, includeWeekends = false, now = new Date() }
) {
  const busy = events
    .filter(e => !e.allDay && e.status != "CANCELLED" && e.start && e.end)
    .map(e => [new Date(e.start).getTime(), new Date(e.end).getTime()])
    .sort((a, b) => a[0] - b[0]);
  const slots = [];
  const day = new Date(from);
  day.setHours(0, 0, 0, 0);
  const last = new Date(to);
  const dur = durationMin * 60000;
  const step = 30 * 60000;

  while (day <= last && slots.length < maxSlots) {
    const dow = day.getDay();
    if (includeWeekends || (dow != 0 && dow != 6)) {
      const dayStart = atTime(day, workStart).getTime();
      const dayEnd = atTime(day, workEnd).getTime();
      // first candidate: work start, or the next half hour from now
      let t = Math.max(dayStart, Math.ceil(now.getTime() / step) * step, new Date(from).getTime());
      t = Math.ceil(t / (15 * 60000)) * (15 * 60000);
      while (t + dur <= dayEnd && slots.length < maxSlots) {
        const clash = busy.find(([s, e]) => s < t + dur && e > t);
        if (clash) {
          t = Math.ceil(clash[1] / (15 * 60000)) * (15 * 60000);
          continue;
        }
        slots.push({ start: localIso(new Date(t)), end: localIso(new Date(t + dur)) });
        // at most two proposals per day, spaced out
        if (slots.filter(s => s.start.startsWith(localIso(day).slice(0, 10))).length >= 2) {
          break;
        }
        t += Math.max(dur, 2 * step);
      }
    }
    day.setDate(day.getDate() + 1);
  }
  return slots;
}

/** Events overlapping [start, end) (timed events only). */
export function findConflicts(events, start, end) {
  const s = new Date(start).getTime();
  const e = new Date(end).getTime();
  return events.filter(
    ev =>
      !ev.allDay &&
      ev.status != "CANCELLED" &&
      new Date(ev.start).getTime() < e &&
      new Date(ev.end).getTime() > s
  );
}

/**
 * Split a compose body into the part the user wrote and the rest
 * (signature, quoted original), so the AI only rewrites the user's text.
 */
export function splitComposeHtml(html) {
  const body = /<body[^>]*>([\s\S]*)<\/body>/i.exec(html);
  const inner = body ? body[1] : html;
  const markers = [
    /<div class="moz-cite-prefix"/i,
    /<blockquote[^>]*type="cite"/i,
    /<div class="moz-signature"/i,
    /<pre class="moz-signature"/i,
    /<div class="moz-forward-container"/i,
  ];
  let cut = inner.length;
  for (const re of markers) {
    const m = re.exec(inner);
    if (m && m.index < cut) {
      cut = m.index;
    }
  }
  return { userHtml: inner.slice(0, cut), restHtml: inner.slice(cut) };
}

export function splitComposePlain(text) {
  const lines = String(text || "").split("\n");
  let cut = lines.length;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] == "-- " || lines[i].startsWith(">") || /^-{3,}.*(Original|Inoltrato|Forwarded)/i.test(lines[i])) {
      cut = i;
      // include the "On ... wrote:" line before quoted text
      if (lines[i].startsWith(">") && i > 0 && /:\s*$/.test(lines[i - 1])) {
        cut = i - 1;
      }
      break;
    }
  }
  return { userText: lines.slice(0, cut).join("\n"), restText: lines.slice(cut).join("\n") };
}
