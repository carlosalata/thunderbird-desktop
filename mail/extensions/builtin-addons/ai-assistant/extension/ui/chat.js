/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { renderMarkdown, wireEmailRefs } from "./markdown.js";

const $ = id => document.getElementById(id);
const messagesEl = $("messages");
const input = $("input");
const scroller = $("scroll");

let sessionId = sessionStorage.getItem("sessionId") || newId();
sessionStorage.setItem("sessionId", sessionId);
let busy = false;
let turn = null; // { root, steps, thought, text, buffer, stepEls }

function newId() {
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

const port = messenger.runtime.connect({ name: "chat" });
port.postMessage({ type: "hello" });

wireEmailRefs(messagesEl);

// ------------------------------------------------------------- status
async function refreshStatus() {
  const res = await messenger.runtime.sendMessage({ cmd: "status" });
  const dot = $("status-dot");
  const text = $("status-text");
  if (res?.ok) {
    const { model, hasModel } = res.result;
    dot.className = "dot " + (hasModel ? "ok" : "err");
    text.textContent = hasModel ? `${model} · locale` : `modello "${model}" non trovato`;
  } else {
    dot.className = "dot err";
    text.textContent = "Ollama non raggiungibile";
    $("status").title = res?.error || "";
  }
}
refreshStatus();

// ---------------------------------------------------------- rendering
function scrollDown() {
  scroller.scrollTop = scroller.scrollHeight;
}

function addUser(text) {
  $("welcome").hidden = true;
  const el = document.createElement("div");
  el.className = "turn user";
  el.innerHTML = `<div class="bubble"></div>`;
  el.firstChild.textContent = text;
  messagesEl.append(el);
  scrollDown();
}

function startAssistant() {
  const root = document.createElement("div");
  root.className = "turn assistant";
  root.innerHTML = `<div class="bubble"><div class="steps"></div><div class="text md"><span class="typing"><span class="spinner"></span> sto pensando…</span></div></div>`;
  messagesEl.append(root);
  turn = {
    root,
    steps: root.querySelector(".steps"),
    text: root.querySelector(".text"),
    buffer: "",
    stepEls: new Map(),
  };
  scrollDown();
}

function renderBuffer() {
  turn.text.innerHTML = renderMarkdown(turn.buffer);
  scrollDown();
}

function stepEl(name, label) {
  let el = turn.stepEls.get(name);
  if (!el || !el.classList.contains("running")) {
    el = document.createElement("div");
    el.className = "step running";
    el.innerHTML = `<span class="spinner"></span><span></span>`;
    el.lastChild.textContent = label || name;
    turn.steps.append(el);
    turn.stepEls.set(name, el);
  }
  return el;
}

function finishStep(name, cls, note) {
  const el = turn.stepEls.get(name) || stepEl(name, name);
  el.classList.remove("running");
  el.classList.add(cls);
  el.querySelector(".spinner")?.remove();
  if (note) {
    el.title = note;
    el.lastChild.textContent += ` — ${note}`;
  }
}

function addConfirm({ id, summary }) {
  const box = document.createElement("div");
  box.className = "confirm";
  box.innerHTML = `<div class="q"></div><div class="btns"><button class="primary">Conferma</button><button>Annulla</button></div>`;
  box.querySelector(".q").textContent = "Posso procedere? " + summary;
  const [ok, no] = box.querySelectorAll("button");
  const answer = value => {
    port.postMessage({ type: "confirm_response", id, ok: value });
    box.classList.add("answered");
    box.querySelector(".q").textContent += value ? "  ✓ confermato" : "  ✕ annullato";
  };
  ok.onclick = () => answer(true);
  no.onclick = () => answer(false);
  turn.steps.append(box);
  scrollDown();
  ok.focus();
}

function setBusy(value) {
  busy = value;
  $("btn-send").hidden = value;
  $("btn-stop").hidden = !value;
}

// ------------------------------------------------------------ events
port.onMessage.addListener(ev => {
  switch (ev.type) {
    case "inject":
      input.value = ev.text;
      send();
      return;
  }
  if (!turn) {
    return;
  }
  switch (ev.type) {
    case "step":
      turn.buffer = "";
      break;
    case "token":
      turn.buffer += ev.text;
      renderBuffer();
      break;
    case "tool_start": {
      // text produced before a tool call is an intermediate note
      if (turn.buffer.trim()) {
        const t = document.createElement("div");
        t.className = "thought";
        t.textContent = turn.buffer.trim();
        turn.steps.append(t);
      }
      turn.buffer = "";
      turn.text.innerHTML = `<span class="typing"><span class="spinner"></span> sto lavorando…</span>`;
      stepEl(ev.name, ev.label);
      scrollDown();
      break;
    }
    case "tool_end":
      finishStep(ev.name, ev.cancelled ? "cancelled" : ev.ok ? "done" : "failed", ev.cancelled ? "annullato" : ev.error);
      break;
    case "confirm":
      addConfirm(ev);
      break;
    case "done":
      turn.buffer = ev.text || "";
      renderBuffer();
      if (!turn.buffer.trim()) {
        turn.text.innerHTML = `<span class="muted">(nessuna risposta)</span>`;
      }
      turn = null;
      setBusy(false);
      autosize();
input.focus();
      break;
    case "error": {
      turn.root.classList.add("error");
      turn.text.innerHTML = renderMarkdown(`**Errore:** ${ev.message}`);
      turn = null;
      setBusy(false);
      refreshStatus();
      break;
    }
  }
});

// ------------------------------------------------------------- input
function send() {
  const text = input.value.trim();
  if (!text || busy) {
    return;
  }
  input.value = "";
  autosize();
  addUser(text);
  startAssistant();
  setBusy(true);
  port.postMessage({ type: "send", sessionId, text });
}

function autosize() {
  input.style.height = "auto";
  input.style.height = Math.min(input.scrollHeight, 180) + "px";
  input.style.overflowY = input.scrollHeight > 180 ? "auto" : "hidden";
}

input.addEventListener("input", autosize);
input.addEventListener("keydown", e => {
  if (e.key == "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    send();
  }
});
$("btn-send").onclick = send;
$("btn-stop").onclick = () => port.postMessage({ type: "stop" });
$("btn-new").onclick = () => {
  if (busy) {
    port.postMessage({ type: "stop" });
  }
  port.postMessage({ type: "reset", sessionId });
  sessionId = newId();
  sessionStorage.setItem("sessionId", sessionId);
  messagesEl.innerHTML = "";
  $("welcome").hidden = false;
  autosize();
input.focus();
};
$("btn-options").onclick = () => messenger.runtime.openOptionsPage();
$("btn-calendar").onclick = () => messenger.runtime.sendMessage({ cmd: "openCalendar" });
document.querySelectorAll(".chip").forEach(chip => {
  chip.onclick = () => {
    input.value = chip.dataset.prompt;
    send();
  };
});
autosize();
input.focus();
