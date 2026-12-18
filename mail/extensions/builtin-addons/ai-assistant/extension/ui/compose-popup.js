/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { htmlToText, splitComposeHtml, splitComposePlain, textToHtml } from "../background/util.js";

const $ = id => document.getElementById(id);

const [tab] = await messenger.tabs.query({ active: true, currentWindow: true });
let details = await messenger.compose.getComposeDetails(tab.id);

function currentUserText() {
  if (details.isPlainText) {
    return splitComposePlain(details.plainTextBody || "").userText.trim();
  }
  return htmlToText(splitComposeHtml(details.body || "").userHtml);
}

async function run(mode, instructions) {
  details = await messenger.compose.getComposeDetails(tab.id);
  const text = currentUserText();
  $("result-card").hidden = false;
  if (!text) {
    $("status").textContent = "Scrivi prima qualcosa nel messaggio (anche solo degli appunti).";
    return;
  }
  $("status").innerHTML = `<span class="spinner"></span> riscrivo…`;
  $("result").hidden = true;
  $("result-actions").hidden = true;
  document.querySelectorAll("button").forEach(b => (b.disabled = true));
  try {
    const res = await messenger.runtime.sendMessage({ cmd: "rewrite", text, mode, instructions });
    if (!res?.ok) {
      throw new Error(res?.error);
    }
    $("result").value = res.result;
    $("result").hidden = false;
    $("result-actions").hidden = false;
    $("status").textContent = "Puoi ritoccare il testo prima di sostituirlo.";
  } catch (e) {
    $("status").textContent = e.message;
  } finally {
    document.querySelectorAll("button").forEach(b => (b.disabled = false));
  }
}

async function apply() {
  details = await messenger.compose.getComposeDetails(tab.id);
  const text = $("result").value.trim();
  if (details.isPlainText) {
    const { restText } = splitComposePlain(details.plainTextBody || "");
    await messenger.compose.setComposeDetails(tab.id, {
      plainTextBody: text + (restText ? "\n\n" + restText : ""),
    });
  } else {
    const body = details.body || "";
    const { restHtml } = splitComposeHtml(body);
    const inner = textToHtml(text) + (restHtml ? "<br>" + restHtml : "");
    const next = /<body[^>]*>[\s\S]*<\/body>/i.test(body)
      ? body.replace(/(<body[^>]*>)[\s\S]*(<\/body>)/i, (m, open, close) => open + inner + close)
      : inner;
    await messenger.compose.setComposeDetails(tab.id, { body: next });
  }
  window.close();
}

document.querySelectorAll("[data-mode]").forEach(b => (b.onclick = () => run(b.dataset.mode)));
$("btn-custom").onclick = () => run("custom", $("instr").value);
$("instr").onkeydown = e => e.key == "Enter" && run("custom", $("instr").value);
$("btn-apply").onclick = apply;
$("btn-cancel").onclick = () => window.close();
