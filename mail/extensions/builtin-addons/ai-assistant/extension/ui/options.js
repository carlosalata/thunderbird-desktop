/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { DEFAULTS, getSettings, saveSettings } from "../background/settings.js";

const $ = id => document.getElementById(id);
const FIELDS = Object.keys(DEFAULTS).filter(k => $(k));

function fill(settings) {
  for (const k of FIELDS) {
    const el = $(k);
    if (el.type == "checkbox") {
      el.checked = !!settings[k];
    } else if (el.tagName != "SELECT") {
      el.value = settings[k] ?? "";
    }
  }
}

function read() {
  const out = {};
  for (const k of FIELDS) {
    const el = $(k);
    if (el.tagName == "SELECT" && !el.options.length) {
      continue; // list not loaded yet: keep the saved value
    }
    if (el.type == "checkbox") {
      out[k] = el.checked;
    } else if (el.type == "number") {
      out[k] = Number(el.value);
    } else {
      out[k] = el.value.trim();
    }
  }
  return out;
}

function setOptions(select, items, selected) {
  select.innerHTML = "";
  for (const { value, label } of items) {
    const o = document.createElement("option");
    o.value = value;
    o.textContent = label;
    select.append(o);
  }
  if (selected != null && !items.some(i => i.value == selected)) {
    const o = document.createElement("option");
    o.value = selected;
    o.textContent = `${selected} (non trovato)`;
    select.append(o);
  }
  select.value = selected ?? "";
}

async function testConnection() {
  const conn = $("conn");
  conn.innerHTML = `<span class="spinner"></span> <span>verifica…</span>`;
  // save the URL first so the background uses it
  await saveSettings({ ollamaUrl: $("ollamaUrl").value.trim() || DEFAULTS.ollamaUrl });
  const s = await getSettings();
  const res = await messenger.runtime.sendMessage({ cmd: "status" });
  if (!res?.ok) {
    conn.innerHTML = `<span class="dot err"></span> <span></span>`;
    conn.lastChild.textContent = res?.error || "errore";
    setOptions($("model"), [], s.model);
    setOptions($("fastModel"), [], s.fastModel);
    return;
  }
  const models = res.result.models.filter(m => !m.embedding);
  conn.innerHTML = `<span class="dot ok"></span> <span>connesso · ${models.length} modelli</span>`;
  const items = models.map(m => ({
    value: m.name,
    label: `${m.name} ${m.size ? `(${m.size})` : ""}${m.tools ? "" : " — senza strumenti"}`,
  }));
  setOptions($("model"), items, s.model);
  setOptions($("fastModel"), items, s.fastModel);
}

async function loadCalendars() {
  const s = await getSettings();
  let cals = [];
  try {
    cals = await messenger.aiCalendar.getCalendars();
  } catch (e) {
    $("cal-hint").textContent = "Impossibile leggere i calendari: " + e.message;
  }
  const writable = cals.filter(c => c.writable);
  setOptions(
    $("defaultCalendarId"),
    [
      { value: "", label: "Automatico (primo calendario sincronizzato scrivibile)" },
      ...writable.map(c => ({
        value: c.id,
        label: `${c.name}${c.isGoogle ? " — Google" : c.isNetwork ? " — rete (CalDAV)" : " — solo locale"}`,
      })),
    ],
    s.defaultCalendarId
  );
  const google = cals.filter(c => c.isGoogle);
  $("cal-hint").textContent = google.length
    ? `✓ Trovati ${google.length} calendari Google: gli eventi creati lì arrivano anche sul telefono.`
    : cals.some(c => c.isNetwork)
      ? "✓ C'è almeno un calendario di rete (CalDAV): scegli quello sincronizzato col telefono."
      : "Nessun calendario sincronizzato: gli eventi restano solo su questo computer. Segui la guida qui sotto per collegare Google Calendar.";
}

$("btn-test").onclick = testConnection;
$("btn-refresh-cal").onclick = loadCalendars;
$("btn-save").onclick = async () => {
  await saveSettings(read());
  $("saved").textContent = "✓ Salvato";
  setTimeout(() => ($("saved").textContent = ""), 2500);
};
$("btn-open-chat").onclick = () => messenger.runtime.sendMessage({ cmd: "openChat" });

fill(await getSettings());
testConnection();
loadCalendars();
