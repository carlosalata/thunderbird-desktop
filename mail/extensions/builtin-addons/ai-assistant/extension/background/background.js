/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Background page: wires the local AI agent into Thunderbird.

import { describeNow, runAgent } from "./agent.js";
import { OllamaClient } from "./ollama.js";
import { AI_TAGS, addTags, ensureTag, findIcs, insertIntoCompose, readMessage } from "./mail.js";
import { getSettings } from "./settings.js";
import { buildTools } from "./tools.js";
import { findConflicts } from "./util.js";

// ------------------------------------------------------------------ Ollama
// Ollama rejects requests carrying a moz-extension:// Origin (HTTP 403).
// Drop the Origin header on our own requests to the local server only.
messenger.webRequest.onBeforeSendHeaders.addListener(
  details => {
    const ours = (details.originUrl || details.documentUrl || "").startsWith(
      messenger.runtime.getURL("")
    );
    if (!ours) {
      return {};
    }
    return {
      requestHeaders: details.requestHeaders.filter(h => h.name.toLowerCase() != "origin"),
    };
  },
  { urls: ["http://127.0.0.1/*", "http://localhost/*"] },
  ["blocking", "requestHeaders"]
);

async function client(overrides = {}) {
  const s = await getSettings();
  return new OllamaClient({ ...s, ...overrides });
}

// ---------------------------------------------------- current message state
let lastDisplayed = [];
messenger.messageDisplay.onMessagesDisplayed.addListener((tab, messages) => {
  const list = Array.isArray(messages) ? messages : messages?.messages || [];
  lastDisplayed = list.map(m => m.id);
});

async function getCurrentMessageIds() {
  try {
    const mailTabs = await messenger.mailTabs.query({});
    const active = mailTabs.find(t => t.active) || mailTabs[0];
    if (active) {
      const sel = await messenger.mailTabs.getSelectedMessages(active.id);
      const list = Array.isArray(sel) ? sel : sel?.messages || [];
      if (list.length) {
        return list.map(m => m.id);
      }
    }
  } catch (e) {
    console.warn("getSelectedMessages", e);
  }
  return lastDisplayed;
}

const tools = buildTools({ getSettings, getCurrentMessageIds });

// ------------------------------------------------------------- chat space
const SPACE = "assistente_ai";
let pendingPrompt = null;
const chatPorts = new Set();

async function ensureSpace() {
  try {
    const existing = await messenger.spaces.query({ name: SPACE });
    if (existing.length) {
      return existing[0];
    }
    return await messenger.spaces.create(SPACE, messenger.runtime.getURL("ui/chat.html"), {
      title: "Assistente AI",
      defaultIcons: "icons/agent.svg",
    });
  } catch (e) {
    console.warn("spaces non disponibile", e);
    return null;
  }
}

async function openChat(prompt) {
  if (prompt) {
    pendingPrompt = prompt;
    for (const port of chatPorts) {
      port.postMessage({ type: "inject", text: prompt });
      pendingPrompt = null;
    }
  }
  const space = await ensureSpace();
  if (space) {
    await messenger.spaces.open(space.id);
  } else {
    await messenger.tabs.create({ url: messenger.runtime.getURL("ui/chat.html") });
  }
}

messenger.browserAction.onClicked.addListener(() => openChat());

const sessions = new Map(); // sessionId -> history

messenger.runtime.onConnect.addListener(port => {
  if (port.name != "chat") {
    return;
  }
  chatPorts.add(port);
  let controller = null;
  const confirms = new Map();
  let confirmSeq = 0;

  port.onDisconnect.addListener(() => {
    chatPorts.delete(port);
    controller?.abort();
    for (const resolve of confirms.values()) {
      resolve(false);
    }
  });

  port.onMessage.addListener(async msg => {
    if (msg.type == "confirm_response") {
      confirms.get(msg.id)?.(!!msg.ok);
      confirms.delete(msg.id);
      return;
    }
    if (msg.type == "stop") {
      controller?.abort();
      return;
    }
    if (msg.type == "reset") {
      sessions.delete(msg.sessionId);
      return;
    }
    if (msg.type == "hello") {
      if (pendingPrompt) {
        port.postMessage({ type: "inject", text: pendingPrompt });
        pendingPrompt = null;
      }
      return;
    }
    if (msg.type != "send") {
      return;
    }

    if (!sessions.has(msg.sessionId)) {
      sessions.set(msg.sessionId, []);
    }
    const history = sessions.get(msg.sessionId);
    controller = new AbortController();
    try {
      const settings = await getSettings();
      const result = await runAgent({
        client: new OllamaClient(settings),
        settings,
        tools,
        history,
        userMessage: msg.text,
        signal: controller.signal,
        onEvent: ev => port.postMessage(ev),
        confirm: ({ name, summary }) =>
          new Promise(resolve => {
            const id = ++confirmSeq;
            confirms.set(id, resolve);
            port.postMessage({ type: "confirm", id, name, summary });
          }),
      });
      port.postMessage({ type: "done", text: result.text });
    } catch (e) {
      if (e.name == "AbortError") {
        port.postMessage({ type: "done", text: "_(interrotto)_", aborted: true });
      } else {
        console.error(e);
        port.postMessage({ type: "error", message: e.message || String(e) });
      }
    } finally {
      controller = null;
    }
  });
});

// ----------------------------------------------------- one-shot AI actions
const SUMMARY_SCHEMA = {
  type: "object",
  properties: {
    riassunto: { type: "string" },
    punti_chiave: { type: "array", items: { type: "string" } },
    azioni_richieste: { type: "array", items: { type: "string" } },
    scadenze: { type: "array", items: { type: "string" } },
    priorita: { type: "string", enum: ["alta", "media", "bassa"] },
    categoria: { type: "string", enum: Object.keys(AI_TAGS) },
    serve_risposta: { type: "boolean" },
  },
  required: ["riassunto", "punti_chiave", "azioni_richieste", "priorita", "categoria", "serve_risposta"],
};

const EVENTS_SCHEMA = {
  type: "object",
  properties: {
    eventi: {
      type: "array",
      items: {
        type: "object",
        properties: {
          titolo: { type: "string" },
          inizio: { type: "string", description: "YYYY-MM-DDTHH:MM o YYYY-MM-DD" },
          fine: { type: "string" },
          tutto_il_giorno: { type: "boolean" },
          luogo: { type: "string" },
          note: { type: "string" },
        },
        required: ["titolo", "inizio"],
      },
    },
  },
  required: ["eventi"],
};

const summaryCache = new Map();

function emailPrompt(m) {
  return (
    `Da: ${m.from}\nA: ${m.to || ""}\nData: ${m.date}\nOggetto: ${m.subject}\n` +
    (m.attachments ? `Allegati: ${m.attachments.join(", ")}\n` : "") +
    `\n${m.body}`
  );
}

async function summarize(messageId, { force = false } = {}) {
  if (!force && summaryCache.has(messageId)) {
    return summaryCache.get(messageId);
  }
  const s = await getSettings();
  const m = await readMessage(messageId, s.maxBodyChars);
  const c = await client();
  const result = await c.json({
    schema: SUMMARY_SCHEMA,
    system:
      `Analizzi email per ${s.userName || "l'utente"}. Oggi è ${describeNow()}. ` +
      `Rispondi in ${s.language}, solo con il JSON richiesto. Riassunto: massimo 3 frasi. ` +
      `Categoria: urgente (scadenza vicina o problema), da_rispondere (serve una risposta), ` +
      `riunione (inviti/appuntamenti), informativo, newsletter (marketing/notiziari), spam_sospetto.`,
    prompt: emailPrompt(m),
  });
  summaryCache.set(messageId, result);
  return result;
}

async function suggestReply(messageId, instructions) {
  const s = await getSettings();
  const m = await readMessage(messageId, s.maxBodyChars);
  const c = await client();
  const msg = await c.chat({
    messages: [
      {
        role: "system",
        content:
          `Scrivi risposte email per conto di ${s.userName || "l'utente"}. Oggi è ${describeNow()}. ` +
          `Scrivi nella stessa lingua dell'email ricevuta. Solo il testo della risposta (saluto, corpo, chiusura` +
          (s.userName ? `, firma "${s.userName}"` : "") +
          `), senza oggetto, senza citare l'originale, senza commenti. Non inventare impegni o dati non presenti: ` +
          `se servono informazioni che non hai, usa segnaposto tra parentesi quadre.`,
      },
      {
        role: "user",
        content: `Email ricevuta:\n${emailPrompt(m)}\n\nIstruzioni per la risposta: ${instructions || "risposta cortese e concisa"}`,
      },
    ],
  });
  return msg.content;
}

async function extractEvents(messageId) {
  const s = await getSettings();
  const ics = await findIcs(messageId).catch(() => null);
  let events;
  let source = "testo";
  if (ics) {
    const parsed = await messenger.aiCalendar.parseICS(ics);
    source = "invito";
    events = parsed.events.map(e => ({
      titolo: e.title,
      inizio: e.start,
      fine: e.end,
      tutto_il_giorno: e.allDay,
      luogo: e.location,
      note: e.description,
    }));
  } else {
    const m = await readMessage(messageId, s.maxBodyChars);
    const c = await client();
    const r = await c.json({
      schema: EVENTS_SCHEMA,
      system:
        `Estrai appuntamenti, riunioni e scadenze con data precisa da un'email. Oggi è ${describeNow()}. ` +
        `Converti date relative ("giovedì prossimo") in date assolute, considerando la data dell'email. ` +
        `Formato YYYY-MM-DDTHH:MM, o YYYY-MM-DD se manca l'ora (tutto_il_giorno=true). ` +
        `Se non ci sono date certe restituisci eventi vuoto. Titoli brevi in ${s.language}.`,
      prompt: emailPrompt(m),
    });
    events = r.eventi || [];
  }
  for (const ev of events) {
    try {
      if (!ev.tutto_il_giorno && ev.inizio && ev.inizio.includes("T")) {
        const start = new Date(ev.inizio);
        const end = ev.fine ? new Date(ev.fine) : new Date(start.getTime() + s.defaultMeetingMinutes * 60000);
        const around = await messenger.aiCalendar.getEvents(ev.inizio, ev.fine || end.toISOString());
        ev.conflitti = findConflicts(around, start, end).map(x => x.title);
      }
    } catch (e) {
      ev.conflitti = [];
    }
  }
  return { source, events };
}

async function addEventFromPopup(ev) {
  const s = await getSettings();
  const allDay = !!ev.tutto_il_giorno || !String(ev.inizio).includes("T");
  return messenger.aiCalendar.createEvent({
    title: ev.titolo,
    start: allDay ? String(ev.inizio).slice(0, 10) : ev.inizio,
    end: ev.fine ? (allDay ? String(ev.fine).slice(0, 10) : ev.fine) : undefined,
    allDay,
    location: ev.luogo,
    description: ev.note,
    calendarId: s.defaultCalendarId || undefined,
    reminderMinutes: s.reminderMinutes,
    durationMinutes: s.defaultMeetingMinutes,
  });
}

const REWRITE_MODES = {
  migliora: "Migliora il testo: più chiaro, scorrevole e professionale, mantenendo il significato e la lingua.",
  formale: "Riscrivi il testo con un tono più formale e cortese.",
  informale: "Riscrivi il testo con un tono più amichevole e diretto.",
  breve: "Accorcia il testo mantenendo tutte le informazioni importanti.",
  correggi: "Correggi solo errori di ortografia, grammatica e punteggiatura, senza cambiare lo stile.",
  inglese: "Traduci il testo in inglese, con tono professionale.",
  italiano: "Traduci il testo in italiano, con tono professionale.",
  espandi: "Trasforma questi appunti in un'email completa e ben scritta, con saluto e chiusura.",
};

async function rewrite(text, mode, instructions) {
  const s = await getSettings();
  const task = instructions?.trim() || REWRITE_MODES[mode] || REWRITE_MODES.migliora;
  const c = await client();
  const msg = await c.chat({
    messages: [
      {
        role: "system",
        content:
          "Sei un assistente di scrittura email. Restituisci SOLO il testo riscritto, senza commenti, " +
          "senza virgolette e senza oggetto. Mantieni nomi, cifre, date e link esattamente come sono." +
          (s.userName ? ` L'autore è ${s.userName}.` : ""),
      },
      { role: "user", content: `${task}\n\nTesto:\n${text}` },
    ],
  });
  return msg.content;
}

async function askAboutEmail(messageId, question) {
  const s = await getSettings();
  const m = await readMessage(messageId, s.maxBodyChars);
  const c = await client();
  const msg = await c.chat({
    messages: [
      {
        role: "system",
        content: `Rispondi in ${s.language} a domande su un'email, in modo breve. Oggi è ${describeNow()}.`,
      },
      { role: "user", content: `Email:\n${emailPrompt(m)}\n\nDomanda: ${question}` },
    ],
  });
  return msg.content;
}

// ------------------------------------------------------ automatic triage
const triageQueue = [];
let triageRunning = false;

async function triageMessage(id) {
  const s = await getSettings();
  const m = await readMessage(id, 1500);
  const c = await client({ model: s.fastModel || s.model });
  const r = await c.json({
    schema: {
      type: "object",
      properties: {
        categoria: { type: "string", enum: Object.keys(AI_TAGS) },
        riassunto: { type: "string" },
        serve_risposta: { type: "boolean" },
      },
      required: ["categoria", "riassunto", "serve_risposta"],
    },
    system:
      `Classifica email in arrivo. Oggi è ${describeNow()}. Rispondi in ${s.language} solo col JSON. ` +
      `categoria: urgente (scadenza vicina, problema, richiesta importante), da_rispondere, riunione (inviti, appuntamenti), ` +
      `informativo, newsletter (marketing, notiziari, notifiche automatiche), spam_sospetto (phishing, truffe). ` +
      `riassunto: una frase.`,
    prompt: emailPrompt(m),
  });
  const category = AI_TAGS[r.categoria] ? r.categoria : "informativo";
  await addTags(id, [await ensureTag(category)]);
  const { triage = {} } = await messenger.storage.local.get("triage");
  triage[id] = { category, summary: r.riassunto, needsReply: !!r.serve_risposta, at: Date.now() };
  const ids = Object.keys(triage);
  if (ids.length > 800) {
    ids.sort((a, b) => triage[a].at - triage[b].at).slice(0, ids.length - 800).forEach(k => delete triage[k]);
  }
  await messenger.storage.local.set({ triage });
  if (category == "urgente" && s.notifyUrgent) {
    messenger.notifications.create(`urgente-${id}`, {
      type: "basic",
      iconUrl: "icons/agent.svg",
      title: `Email urgente: ${m.subject}`,
      message: `${m.from}\n${r.riassunto}`,
    });
  }
  return triage[id];
}

async function pumpTriage() {
  if (triageRunning) {
    return;
  }
  triageRunning = true;
  try {
    while (triageQueue.length) {
      const id = triageQueue.shift();
      try {
        await triageMessage(id);
      } catch (e) {
        console.warn("triage fallito", id, e);
      }
    }
  } finally {
    triageRunning = false;
  }
}

messenger.messages.onNewMailReceived.addListener(async (folder, messageList) => {
  const s = await getSettings();
  if (!s.autoTriage) {
    return;
  }
  const isInbox = folder.type == "inbox" || (folder.specialUse || []).includes("inbox");
  if (!isInbox) {
    return;
  }
  const list = Array.isArray(messageList) ? messageList : messageList?.messages || [];
  for (const m of list.slice(0, 30)) {
    if (!m.junk) {
      triageQueue.push(m.id);
    }
  }
  pumpTriage();
});

messenger.notifications.onClicked.addListener(id => {
  const m = /^urgente-(\d+)$/.exec(id);
  if (m) {
    messenger.messageDisplay.open({ messageId: Number(m[1]), location: "tab" }).catch(() => {});
  }
});

// ------------------------------------------------------------- menus
messenger.menus.create({ id: "ai-summary", title: "AI: riassumi", contexts: ["message_list"] });
messenger.menus.create({ id: "ai-reply", title: "AI: prepara una risposta", contexts: ["message_list"] });
messenger.menus.create({ id: "ai-events", title: "AI: aggiungi appuntamenti al calendario", contexts: ["message_list"] });
messenger.menus.create({ id: "ai-triage", title: "AI: classifica ed etichetta", contexts: ["message_list"] });
// Entries in Thunderbird's own Tools menu.
messenger.menus.create({ id: "ai-open", title: "Assistente AI", contexts: ["tools_menu"] });
messenger.menus.create({ id: "ai-settings", title: "Impostazioni Assistente AI", contexts: ["tools_menu"] });

messenger.commands.onCommand.addListener(command => {
  if (command == "open-assistant") {
    openChat();
  }
});

messenger.menus.onClicked.addListener(async info => {
  if (info.menuItemId == "ai-open") {
    openChat();
    return;
  }
  if (info.menuItemId == "ai-settings") {
    messenger.runtime.openOptionsPage();
    return;
  }
  const sel = info.selectedMessages;
  const ids = (Array.isArray(sel) ? sel : sel?.messages || []).map(m => m.id);
  if (!ids.length) {
    return;
  }
  switch (info.menuItemId) {
    case "ai-summary":
      openChat(
        ids.length == 1
          ? `Riassumi l'email con id ${ids[0]}: punti chiave e cosa devo fare.`
          : `Riassumi le email con id ${ids.slice(0, 10).join(", ")}: punti chiave e cosa devo fare.`
      );
      break;
    case "ai-reply":
      openChat(`Leggi l'email con id ${ids[0]} e prepara una bozza di risposta adeguata.`);
      break;
    case "ai-events":
      openChat(
        `Leggi l'email con id ${ids[0]}, individua appuntamenti, riunioni o scadenze e aggiungili al calendario (controlla i conflitti).`
      );
      break;
    case "ai-triage":
      ids.slice(0, 30).forEach(id => triageQueue.push(id));
      pumpTriage();
      break;
  }
});

// ------------------------------------------------- messages from UI pages
messenger.runtime.onMessage.addListener((msg, sender) => {
  const handlers = {
    status: async () => {
      const c = await client();
      const models = await c.listModels();
      const s = await getSettings();
      return { ok: true, models, model: s.model, hasModel: models.some(m => m.name == s.model) };
    },
    summarize: () => summarize(msg.messageId, msg),
    suggestReply: () => suggestReply(msg.messageId, msg.instructions),
    openDraft: async () => {
      const tab = await messenger.compose.beginReply(
        msg.messageId,
        msg.replyAll ? "replyToAll" : "replyToSender"
      );
      await insertIntoCompose(tab.id, msg.text);
      return true;
    },
    extractEvents: () => extractEvents(msg.messageId),
    addEvent: () => addEventFromPopup(msg.event),
    rewrite: () => rewrite(msg.text, msg.mode, msg.instructions),
    ask: () => askAboutEmail(msg.messageId, msg.question),
    openChat: () => openChat(msg.prompt),
    triage: async () => triageMessage(msg.messageId),
    getTriage: async () => {
      const { triage = {} } = await messenger.storage.local.get("triage");
      return triage[msg.messageId] || null;
    },
    openMessage: () => messenger.messageDisplay.open({ messageId: msg.messageId, location: "tab" }),
    openCalendar: () => messenger.aiCalendar.openCalendarTab(),
  };
  const handler = handlers[msg?.cmd];
  if (!handler) {
    return undefined;
  }
  return handler().then(
    result => ({ ok: true, result }),
    error => ({ ok: false, error: error?.message || String(error) })
  );
});

// -------------------------------------------------------------- startup
messenger.runtime.onInstalled.addListener(({ reason }) => {
  if (reason == "install") {
    messenger.runtime.openOptionsPage();
  }
});

ensureSpace();
