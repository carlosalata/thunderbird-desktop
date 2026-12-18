/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { escapeHtml } from "../background/util.js";
import { renderMarkdown } from "./markdown.js";

const $ = id => document.getElementById(id);

async function call(cmd, args = {}) {
  const res = await messenger.runtime.sendMessage({ cmd, ...args });
  if (!res?.ok) {
    throw new Error(res?.error || "Errore sconosciuto");
  }
  return res.result;
}

const fmtWhen = (start, end, allDay) => {
  const s = String(start || "").replace("T", " ").slice(0, 16);
  const e = String(end || "").replace("T", " ").slice(0, 16);
  if (allDay) {
    return `${s.slice(0, 10)} (tutto il giorno)`;
  }
  return e ? `${s} → ${e.slice(0, 10) == s.slice(0, 10) ? e.slice(11) : e}` : s;
};

const [tab] = await messenger.tabs.query({ active: true, currentWindow: true });
const message = await messenger.messageDisplay.getDisplayedMessage(tab.id);

if (!message) {
  document.body.innerHTML = `<div class="popup muted">Apri un'email per usare l'assistente.</div>`;
  throw new Error("no message");
}

$("subject").textContent = message.subject || "(senza oggetto)";
$("from").textContent = message.author;

// ----------------------------------------------------------- summary
async function loadSummary(force = false) {
  try {
    const s = await call("summarize", { messageId: message.id, force });
    const list = (title, items) =>
      items?.length ? `\n\n**${title}**\n${items.map(i => `- ${i}`).join("\n")}` : "";
    $("summary").innerHTML = renderMarkdown(
      s.riassunto + list("Punti chiave", s.punti_chiave) + list("Da fare", s.azioni_richieste) + list("Scadenze", s.scadenze)
    );
    const badge = $("priority");
    badge.hidden = false;
    badge.className = `badge ${s.priorita}`;
    badge.textContent = `priorità ${s.priorita}${s.serve_risposta ? " · serve risposta" : ""}`;
  } catch (e) {
    $("summary").innerHTML = `<span class="muted">${escapeHtml(e.message)}</span>`;
  }
}
loadSummary();

// ------------------------------------------------------------- reply
$("btn-reply").onclick = () => {
  $("reply-card").hidden = false;
  $("reply-instr").focus();
};

async function generateReply() {
  $("reply-status").innerHTML = `<span class="spinner"></span> scrivo la risposta…`;
  $("btn-reply-gen").disabled = true;
  try {
    const text = await call("suggestReply", { messageId: message.id, instructions: $("reply-instr").value });
    $("reply-text").value = text;
    $("reply-text").hidden = false;
    $("reply-actions").hidden = false;
    $("reply-status").textContent = "Puoi modificare il testo prima di aprirlo.";
  } catch (e) {
    $("reply-status").textContent = e.message;
  } finally {
    $("btn-reply-gen").disabled = false;
  }
}
$("btn-reply-gen").onclick = generateReply;
$("reply-instr").onkeydown = e => e.key == "Enter" && generateReply();

async function openDraft(replyAll) {
  await call("openDraft", { messageId: message.id, text: $("reply-text").value, replyAll });
  window.close();
}
$("btn-draft").onclick = () => openDraft(false);
$("btn-draft-all").onclick = () => openDraft(true);

// ------------------------------------------------------------ events
$("btn-events").onclick = async () => {
  const box = $("events");
  $("events-card").hidden = false;
  box.innerHTML = `<span class="spinner"></span> <span class="muted">cerco date e appuntamenti…</span>`;
  try {
    const { source, events } = await call("extractEvents", { messageId: message.id });
    if (!events.length) {
      box.innerHTML = `<span class="muted">Nessun appuntamento con data precisa in questa email.</span>`;
      return;
    }
    box.innerHTML = "";
    if (source == "invito") {
      box.insertAdjacentHTML(
        "beforeend",
        `<div class="muted" style="font-size:12px;margin-bottom:4px">Invito di calendario: per accettare usa anche i pulsanti dell'invito in Thunderbird.</div>`
      );
    }
    for (const ev of events) {
      const row = document.createElement("div");
      row.className = "event";
      row.innerHTML = `<div><div><strong></strong></div><div class="when"></div><div class="conflict"></div></div><button class="primary">Aggiungi</button>`;
      row.querySelector("strong").textContent = ev.titolo;
      row.querySelector(".when").textContent =
        fmtWhen(ev.inizio, ev.fine, ev.tutto_il_giorno) + (ev.luogo ? ` · ${ev.luogo}` : "");
      row.querySelector(".conflict").textContent = ev.conflitti?.length
        ? `⚠ in conflitto con: ${ev.conflitti.join(", ")}`
        : "";
      const btn = row.querySelector("button");
      btn.onclick = async () => {
        btn.disabled = true;
        btn.textContent = "…";
        try {
          const created = await call("addEvent", { event: ev });
          btn.textContent = "✓ Aggiunto";
          btn.title = `Calendario: ${created.calendarName}`;
        } catch (e) {
          btn.textContent = "Errore";
          btn.title = e.message;
          btn.disabled = false;
        }
      };
      box.append(row);
    }
  } catch (e) {
    box.innerHTML = `<span class="muted">${escapeHtml(e.message)}</span>`;
  }
};

// --------------------------------------------------------- chat / ask
$("btn-chat").onclick = async () => {
  await call("openChat", {
    prompt: `Riguardo all'email con id ${message.id} ("${message.subject}"): leggila e dimmi cosa devo fare.`,
  });
  window.close();
};

async function ask() {
  const q = $("ask").value.trim();
  if (!q) {
    return;
  }
  $("answer").innerHTML = `<span class="spinner"></span>`;
  try {
    $("answer").innerHTML = renderMarkdown(await call("ask", { messageId: message.id, question: q }));
  } catch (e) {
    $("answer").textContent = e.message;
  }
}
$("btn-ask").onclick = ask;
$("ask").onkeydown = e => e.key == "Enter" && ask();
