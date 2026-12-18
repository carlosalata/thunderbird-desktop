/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Thin helpers over the Thunderbird MailExtension API (messenger.*).

import { clip, htmlToText, localIso, normalizeWhitespace, parseAddress, textToHtml } from "./util.js";

export const AI_TAGS = {
  urgente: { key: "ai_urgente", label: "AI: Urgente", color: "#DC2626" },
  da_rispondere: { key: "ai_rispondere", label: "AI: Da rispondere", color: "#EA580C" },
  riunione: { key: "ai_riunione", label: "AI: Riunione", color: "#7C3AED" },
  informativo: { key: "ai_info", label: "AI: Informativo", color: "#2563EB" },
  newsletter: { key: "ai_newsletter", label: "AI: Newsletter", color: "#64748B" },
  spam_sospetto: { key: "ai_spam", label: "AI: Sospetto", color: "#71717A" },
};

const tagsApi = () => messenger.messages.tags;

export async function listTags() {
  try {
    return await tagsApi().list();
  } catch (e) {
    return [];
  }
}

/** Ensure a tag exists; accepts an AI category, an existing label/key or a new label. */
export async function ensureTag(nameOrCategory) {
  const wanted = String(nameOrCategory || "").trim();
  const tags = await listTags();
  const ai = AI_TAGS[wanted.toLowerCase().replace(/\s+/g, "_")];
  if (ai) {
    if (!tags.some(t => t.key == ai.key)) {
      await tagsApi().create(ai.key, ai.label, ai.color);
    }
    return ai.key;
  }
  const existing = tags.find(
    t => t.key.toLowerCase() == wanted.toLowerCase() || t.tag.toLowerCase() == wanted.toLowerCase()
  );
  if (existing) {
    return existing.key;
  }
  const key =
    "ai_" +
    wanted
      .toLowerCase()
      .normalize("NFD")
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_|_$/g, "")
      .slice(0, 30);
  await tagsApi().create(key, wanted, "#0EA5E9");
  return key;
}

export async function addTags(messageId, tagKeys) {
  const msg = await messenger.messages.get(messageId);
  const tags = Array.from(new Set([...(msg.tags || []), ...tagKeys]));
  await messenger.messages.update(messageId, { tags });
  return tags;
}

/** Collect results of messages.query across pages (newest first). */
export async function queryMessages(queryInfo, limit = 20, cap = 400) {
  let page = await messenger.messages.query({ ...queryInfo, messagesPerPage: 100 });
  const out = [...page.messages];
  while (page.id && out.length < cap) {
    page = await messenger.messages.continueList(page.id);
    out.push(...page.messages);
  }
  if (page.id) {
    messenger.messages.abortList(page.id).catch(() => {});
  }
  out.sort((a, b) => new Date(b.date) - new Date(a.date));
  return out.slice(0, limit);
}

export async function inboxFolderIds() {
  const folders = await messenger.folders.query({ specialUse: ["inbox"], isUnified: false });
  return folders.map(f => f.id);
}

export async function allFolders() {
  return messenger.folders.query({ isUnified: false, isVirtual: false });
}

/** Compact representation of a message header for the model. */
export function summarizeHeader(m, { tagLabels = {}, triage = {} } = {}) {
  const out = {
    id: m.id,
    date: m.date ? localIso(new Date(m.date)) : "",
    from: m.author,
    subject: m.subject || "(senza oggetto)",
    read: !!m.read,
  };
  if (m.flagged) {
    out.flagged = true;
  }
  if (m.recipients?.length) {
    out.to = m.recipients.slice(0, 3).join(", ") + (m.recipients.length > 3 ? " …" : "");
  }
  if (m.folder?.name) {
    out.folder = m.folder.name;
  }
  const labels = (m.tags || []).map(k => tagLabels[k] || k);
  if (labels.length) {
    out.tags = labels;
  }
  const t = triage[m.id];
  if (t) {
    out.ai = { categoria: t.category, riassunto: t.summary };
  }
  return out;
}

export async function headerContext() {
  const tags = await listTags();
  const { triage } = await messenger.storage.local.get("triage");
  return {
    tagLabels: Object.fromEntries(tags.map(t => [t.key, t.tag])),
    triage: triage || {},
  };
}

/** Readable body text of a message. */
export async function getBodyText(messageId) {
  try {
    const parts = await messenger.messages.listInlineTextParts(messageId);
    const plain = parts.find(p => p.contentType == "text/plain" && p.content?.trim());
    if (plain) {
      return normalizeWhitespace(plain.content);
    }
    const html = parts.find(p => p.contentType == "text/html");
    if (html) {
      return htmlToText(html.content);
    }
  } catch (e) {
    // fall back to getFull below
  }
  const full = await messenger.messages.getFull(messageId);
  let plain = null;
  let html = null;
  const walk = part => {
    if (part.body && !part.name) {
      if (part.contentType == "text/plain" && plain == null) {
        plain = part.body;
      } else if (part.contentType == "text/html" && html == null) {
        html = part.body;
      }
    }
    (part.parts || []).forEach(walk);
  };
  walk(full);
  if (plain) {
    return normalizeWhitespace(plain);
  }
  return html ? htmlToText(html) : "";
}

/** Full message for the model: headers + body (clipped) + attachment names. */
export async function readMessage(messageId, maxChars = 4000) {
  const m = await messenger.messages.get(messageId);
  const ctx = await headerContext();
  const body = await getBodyText(messageId);
  let attachments = [];
  try {
    attachments = (await messenger.messages.listAttachments(messageId)).map(a => a.name);
  } catch (e) {}
  return {
    ...summarizeHeader(m, ctx),
    cc: (m.ccList || []).join(", ") || undefined,
    attachments: attachments.length ? attachments : undefined,
    body: clip(body, maxChars),
  };
}

/** iCalendar text of an invitation contained in the message, if any. */
export async function findIcs(messageId) {
  const full = await messenger.messages.getFull(messageId);
  let found = null;
  const walk = part => {
    if (!found && /^text\/calendar/i.test(part.contentType || "") && part.body) {
      found = part.body;
    }
    (part.parts || []).forEach(walk);
  };
  walk(full);
  if (found) {
    return found;
  }
  const atts = await messenger.messages.listAttachments(messageId);
  const ics = atts.find(a => /calendar/i.test(a.contentType) || /\.ics$/i.test(a.name || ""));
  if (ics) {
    const file = await messenger.messages.getAttachmentFile(messageId, ics.partName);
    return file.text();
  }
  return null;
}

async function composeDetailsWhenReady(tabId) {
  let lastError;
  for (let i = 0; i < 20; i++) {
    try {
      return await messenger.compose.getComposeDetails(tabId);
    } catch (e) {
      lastError = e;
      await new Promise(r => setTimeout(r, 250));
    }
  }
  throw lastError;
}

/** Put `text` at the top of the compose body, keeping signature and quote. */
export async function insertIntoCompose(tabId, text) {
  const details = await composeDetailsWhenReady(tabId);
  if (details.isPlainText) {
    await messenger.compose.setComposeDetails(tabId, {
      plainTextBody: text + "\n\n" + (details.plainTextBody || ""),
    });
  } else {
    const html = textToHtml(text);
    const body = details.body || "<html><body></body></html>";
    const next = /<body[^>]*>/i.test(body)
      ? body.replace(/<body([^>]*)>/i, m => `${m}${html}<br>`)
      : html + body;
    await messenger.compose.setComposeDetails(tabId, { body: next });
  }
}

/** Search contacts in address books and in mail history. */
export async function findContacts(name, limit = 8) {
  const found = new Map();
  const add = (email, displayName, source) => {
    if (!email || !/@/.test(email)) {
      return;
    }
    const key = email.toLowerCase();
    const prev = found.get(key) || { email: key, name: displayName || "", sources: new Set(), count: 0 };
    prev.name ||= displayName || "";
    prev.sources.add(source);
    prev.count++;
    found.set(key, prev);
  };

  const contactsApi = messenger.addressBooks?.contacts ?? messenger.contacts;
  try {
    const contacts = await contactsApi.quickSearch(name);
    for (const c of contacts) {
      const p = c.properties || {};
      const display =
        p.DisplayName || [p.FirstName, p.LastName].filter(Boolean).join(" ") || vcardField(p.vCard, "FN");
      for (const email of [p.PrimaryEmail, p.SecondEmail, ...vcardEmails(p.vCard)]) {
        add(email, display, "rubrica");
      }
    }
  } catch (e) {
    console.warn("quickSearch fallita", e);
  }

  const since = new Date(Date.now() - 365 * 86400000);
  try {
    for (const m of await queryMessages({ author: name, fromDate: since }, 40)) {
      const a = parseAddress(m.author);
      add(a.email, a.name, "email ricevute");
    }
    for (const m of await queryMessages({ recipients: name, fromDate: since, fromMe: true }, 40)) {
      for (const r of [...(m.recipients || []), ...(m.ccList || [])]) {
        const a = parseAddress(r);
        const needle = name.toLowerCase();
        if (a.name.toLowerCase().includes(needle) || a.email.includes(needle)) {
          add(a.email, a.name, "email inviate");
        }
      }
    }
  } catch (e) {
    console.warn("ricerca contatti nella posta fallita", e);
  }

  return [...found.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, limit)
    .map(c => ({ email: c.email, name: c.name, fonti: [...c.sources].join(", ") }));
}

function vcardField(vcard, field) {
  const m = new RegExp(`^${field}[^:]*:(.*)$`, "im").exec(vcard || "");
  return m ? m[1].trim() : "";
}

function vcardEmails(vcard) {
  return [...String(vcard || "").matchAll(/^EMAIL[^:]*:(.*)$/gim)].map(m => m[1].trim());
}
