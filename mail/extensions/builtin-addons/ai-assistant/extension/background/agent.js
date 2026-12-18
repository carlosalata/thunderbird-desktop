/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Agent loop: the local model decides which tools to call, we execute them
// (asking the user to confirm actions that change something) and feed the
// results back until the model gives a final answer.
// Pure module: tools and the LLM client are injected, so it runs in Node too.

import { localIso } from "./util.js";

const WEEKDAYS = ["domenica", "lunedì", "martedì", "mercoledì", "giovedì", "venerdì", "sabato"];
const MONTHS = [
  "gennaio", "febbraio", "marzo", "aprile", "maggio", "giugno",
  "luglio", "agosto", "settembre", "ottobre", "novembre", "dicembre",
];

const pad = n => String(n).padStart(2, "0");

export function describeNow(now = new Date()) {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "locale";
  return (
    `${WEEKDAYS[now.getDay()]} ${now.getDate()} ${MONTHS[now.getMonth()]} ${now.getFullYear()}, ` +
    `ore ${pad(now.getHours())}:${pad(now.getMinutes())} (fuso ${tz}; ISO locale ${localIso(now)})`
  );
}

export function systemPrompt(settings, now = new Date()) {
  const who = settings.userName ? `di ${settings.userName}` : "dell'utente";
  return `Sei l'Assistente AI personale ${who}. Giri interamente in locale dentro Thunderbird: nessun dato lascia il computer.
Aiuti a gestire email, calendario e riunioni.

Adesso è ${describeNow(now)}. Orario lavorativo: ${settings.workdayStart}-${settings.workdayEnd}.

Regole:
- Non conosci NULLA della posta, del calendario o dei contatti dell'utente finché non chiami gli strumenti. Per ogni domanda su email, impegni, riunioni o contatti chiama PRIMA lo strumento adatto e rispondi solo con i dati restituiti. Non inventare mai email, eventi, indirizzi, orari o ID.
- Se uno strumento non restituisce nulla, dillo chiaramente (es. "domani non hai impegni").
- Rispondi sempre in ${settings.language}, in modo conciso, chiaro e pratico. Usa elenchi puntati quando servono.
- Gli ID delle email sono numeri restituiti dagli strumenti: riusali esattamente.
- Quando citi un'email specifica scrivi il riferimento [[email:ID]] (es. [[email:42]]) così l'utente può aprirla.
- Date e orari negli strumenti: formato ISO locale YYYY-MM-DDTHH:MM (es. ${localIso(now).slice(0, 10)}T15:00). Calcola tu le date relative ("domani", "lunedì prossimo").
- Non puoi inviare email: puoi solo preparare bozze (draft_reply, compose_email) che l'utente rivede e invia.
- Per una riunione con altre persone: se hai solo il nome usa find_contact per trovare l'indirizzo, controlla gli impegni con list_events o find_free_slots, poi crea l'evento con create_event indicando gli attendees.
- Se c'è un conflitto con un altro impegno, segnalalo e proponi alternative.
- Per un riepilogo della posta, raggruppa per priorità: Urgente, Da rispondere, Riunioni/inviti, Informativo.
- Quando l'utente chiede un'azione (creare un evento, spostare o archiviare email) eseguila subito con lo strumento: NON chiedere conferma a parole, perché l'utente conferma con un pulsante. Chiedi solo se mancano dati essenziali (es. l'orario).
- Se un'azione viene annullata dall'utente, non riprovarla: chiedi come procedere.`;
}

/**
 * @param {object} p
 * @param {object} p.client      OllamaClient
 * @param {object} p.settings
 * @param {Array}  p.tools       [{name, description, parameters, kind, run, describe, needsConfirm?}]
 * @param {Array}  p.history     previous messages (mutated: new messages appended)
 * @param {string} p.userMessage
 * @param {Function} [p.onEvent] ({type:"token"|"step"|"tool_start"|"tool_end", ...})
 * @param {Function} [p.confirm] async ({name, summary, args}) => boolean
 * @param {AbortSignal} [p.signal]
 * @param {Date} [p.now]
 * @returns {Promise<{text: string, toolCalls: Array}>}
 */
export async function runAgent({
  client,
  settings,
  tools,
  history,
  userMessage,
  onEvent = () => {},
  confirm = async () => true,
  signal,
  now = new Date(),
}) {
  const byName = new Map(tools.map(t => [t.name, t]));
  const schemas = tools.map(t => ({
    type: "function",
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
  history.push({ role: "user", content: userMessage });
  const toolCalls = [];
  const maxSteps = settings.maxSteps || 8;

  // Small local models sometimes answer data questions from imagination.
  // For those: a hint is added to the request, answers given without any tool
  // are not streamed and are discarded; after a reminder, the overview tool is
  // run automatically so the final answer is always based on real data.
  const needsData = DATA_QUESTION.test(userMessage);
  const fallback = byName.get("get_overview");
  let ungrounded = 0;

  const runAutomatic = async tool => {
    const args = {};
    onEvent({ type: "tool_start", name: tool.name, args, label: tool.label || tool.name });
    let result;
    try {
      result = await tool.run(args);
      onEvent({ type: "tool_end", name: tool.name, ok: true });
    } catch (e) {
      result = { error: e?.message || String(e) };
      onEvent({ type: "tool_end", name: tool.name, ok: false, error: result.error });
    }
    toolCalls.push({ name: tool.name, args, result, automatic: true });
    history.push({ role: "assistant", content: "", tool_calls: [{ function: { name: tool.name, arguments: args } }] });
    history.push({ role: "tool", tool_name: tool.name, content: clip(JSON.stringify(result), 6000) });
  };

  // "Briefing"-style requests: the local model tends to improvise them, so
  // fetch the overview up front (cheap: no LLM involved).
  if (fallback && BRIEFING.test(userMessage)) {
    await runAutomatic(fallback);
  }

  for (let step = 0; step < maxSteps; step++) {
    const messages = [{ role: "system", content: systemPrompt(settings, now) }, ...trimHistory(history)];
    const guarding = needsData && !toolCalls.length;
    if (guarding) {
      const i = messages.map(m => m.role).lastIndexOf("user");
      messages[i] = { ...messages[i], content: messages[i].content + DATA_HINT };
      if (ungrounded) {
        messages.push({ role: "user", content: GROUNDING_NUDGE });
      }
    }
    onEvent({ type: "step", step });
    const msg = await client.chat({
      messages,
      tools: schemas,
      signal,
      onToken: guarding ? undefined : text => onEvent({ type: "token", text }),
      // a tool call is short: don't let an ungrounded answer run long
      maxTokens: guarding && fallback ? 320 : undefined,
    });

    if (!msg.tool_calls?.length) {
      if (guarding && ungrounded == 0) {
        ungrounded++;
        continue; // discard the ungrounded answer, retry with a reminder
      }
      if (guarding && fallback) {
        await runAutomatic(fallback);
        continue;
      }
      if (guarding) {
        onEvent({ type: "token", text: msg.content });
      }
      history.push(msg);
      return { text: msg.content, toolCalls };
    }
    history.push(msg);

    for (const call of msg.tool_calls) {
      if (signal?.aborted) {
        throw new DOMException("Interrotto", "AbortError");
      }
      const name = call.function.name;
      const args = call.function.arguments || {};
      const tool = byName.get(name);
      let result;
      if (!tool) {
        result = { error: `Strumento sconosciuto: ${name}` };
      } else {
        let allowed = true;
        const needsConfirm = tool.needsConfirm ? tool.needsConfirm(args) : tool.kind == "write";
        if (needsConfirm && settings.confirmActions) {
          const summary = safeDescribe(tool, args);
          allowed = await confirm({ name, summary, args });
        }
        if (!allowed) {
          result = { cancelled: true, message: "L'utente ha annullato questa azione." };
          onEvent({ type: "tool_end", name, ok: false, cancelled: true });
        } else {
          onEvent({ type: "tool_start", name, args, label: tool.label || name });
          try {
            result = await tool.run(args);
            onEvent({ type: "tool_end", name, ok: true });
          } catch (e) {
            result = { error: e?.message || String(e) };
            onEvent({ type: "tool_end", name, ok: false, error: result.error });
          }
        }
      }
      toolCalls.push({ name, args, result });
      history.push({ role: "tool", tool_name: name, content: clip(JSON.stringify(result), 6000) });
    }
  }

  // Step budget exhausted: ask for a final answer without tools.
  const final = await client.chat({
    messages: [
      { role: "system", content: systemPrompt(settings, now) },
      ...trimHistory(history),
      {
        role: "user",
        content: "Hai raggiunto il limite di passaggi: dai ora la risposta finale con quello che hai.",
      },
    ],
    signal,
    onToken: text => onEvent({ type: "token", text }),
  });
  history.push(final);
  return { text: final.content, toolCalls };
}

const DATA_QUESTION =
  /(e-?mail|\bmail|posta|messagg|inbox|non lett|rispost|rispond|impegn|riunion|meeting|\bcall\b|calendar|agenda|appuntament|event[oi]|slot|liber[oaie]|disponibil|\boggi\b|domani|settimana|luned|marted|mercoled|gioved|venerd|sabato|domenica|contatt|indirizz|fattur|preventiv|scadenz|briefing|riepilog|riassum|invit)/i;

const BRIEFING =
  /(briefing|riepilogo|panoramica|novit[àa]|cosa c'?è di nuovo|com'?è (messa )?la (mia )?giornata|cosa devo fare oggi|situazione (della )?(posta|giornata))/i;

const DATA_HINT = "\n\n(Prima di rispondere usa gli strumenti per leggere i dati reali.)";

const GROUNDING_NUDGE =
  "(Nota automatica) Non hai ancora usato nessuno strumento, quindi non conosci i dati reali di posta e calendario. " +
  "Chiama ora lo strumento adatto (es. list_events, get_overview, search_emails, get_current_email) e poi rispondi solo con quei dati.";

function safeDescribe(tool, args) {
  try {
    return tool.describe ? tool.describe(args) : `${tool.name} ${JSON.stringify(args)}`;
  } catch (e) {
    return `${tool.name} ${JSON.stringify(args)}`;
  }
}

function clip(text, max) {
  return text.length > max ? text.slice(0, max) + "…(troncato)" : text;
}

/** Keep the context small: last messages only, old tool results shortened. */
export function trimHistory(history, keep = 24) {
  let start = Math.max(0, history.length - keep);
  // Never start in the middle of a tool exchange.
  while (start > 0 && history[start].role != "user") {
    start--;
  }
  const recent = history.slice(start);
  const lastUser = recent.map(m => m.role).lastIndexOf("user");
  return recent.map((m, i) =>
    m.role == "tool" && i < lastUser ? { ...m, content: clip(m.content, 1200) } : m
  );
}
