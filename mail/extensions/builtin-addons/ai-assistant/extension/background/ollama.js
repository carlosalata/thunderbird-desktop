/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Minimal Ollama client (local LLM). No dependency on the messenger API, so it
// can also be used from Node for tests.

export class OllamaError extends Error {}

export class OllamaClient {
  constructor({ ollamaUrl, model, numCtx, temperature, think }) {
    this.baseUrl = (ollamaUrl || "http://127.0.0.1:11434").replace(/\/+$/, "");
    this.model = model;
    this.numCtx = numCtx;
    this.temperature = temperature;
    this.think = !!think;
  }

  async #fetch(path, init) {
    let res;
    try {
      res = await fetch(this.baseUrl + path, init);
    } catch (e) {
      if (e.name == "AbortError") {
        throw e;
      }
      throw new OllamaError(
        `Ollama non raggiungibile su ${this.baseUrl}. È avviato? (${e.message})`
      );
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      if (res.status == 403) {
        throw new OllamaError(
          "Ollama ha rifiutato la richiesta (403). Imposta OLLAMA_ORIGINS=moz-extension://* " +
            "nelle variabili d'ambiente di Ollama e riavvialo."
        );
      }
      if (res.status == 404 && /model/i.test(text)) {
        throw new OllamaError(`Modello non trovato in Ollama: ${text}`);
      }
      throw new OllamaError(`Errore Ollama HTTP ${res.status}: ${text.slice(0, 300)}`);
    }
    return res;
  }

  async listModels() {
    const res = await this.#fetch("/api/tags", { method: "GET" });
    const data = await res.json();
    return (data.models || []).map(m => ({
      name: m.name,
      size: m.details?.parameter_size || "",
      tools: (m.capabilities || []).includes("tools"),
      embedding: (m.capabilities || []).includes("embedding"),
    }));
  }

  /**
   * Chat completion. With onToken the answer is streamed (tool calls are
   * collected from the stream). Returns the assistant message
   * { role, content, tool_calls? }.
   */
  async chat({ messages, tools, model, format, signal, onToken, temperature, maxTokens }) {
    const body = {
      model: model || this.model,
      messages,
      stream: !!onToken,
      think: this.think,
      keep_alive: "30m",
      options: {
        temperature: temperature ?? this.temperature,
        num_ctx: this.numCtx,
      },
    };
    if (maxTokens) {
      body.options.num_predict = maxTokens;
    }
    if (tools?.length) {
      body.tools = tools;
    }
    if (format) {
      body.format = format;
    }
    const res = await this.#fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });

    if (!onToken) {
      const data = await res.json();
      return normalize(data.message);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const out = { role: "assistant", content: "", tool_calls: [] };
    const handle = line => {
      if (!line.trim()) {
        return;
      }
      const chunk = JSON.parse(line);
      if (chunk.error) {
        throw new OllamaError(chunk.error);
      }
      const msg = chunk.message || {};
      if (msg.content) {
        out.content += msg.content;
        onToken(msg.content);
      }
      if (msg.tool_calls?.length) {
        out.tool_calls.push(...msg.tool_calls);
      }
    };
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        handle(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
      }
    }
    handle(buffer);
    return normalize(out);
  }

  /** Ask for a JSON object matching `schema` (structured output). */
  async json({ system, prompt, schema, model, signal }) {
    const msg = await this.chat({
      model,
      signal,
      format: schema,
      temperature: 0,
      messages: [
        { role: "system", content: system },
        { role: "user", content: prompt },
      ],
    });
    try {
      return JSON.parse(msg.content);
    } catch (e) {
      const m = /\{[\s\S]*\}/.exec(msg.content);
      if (m) {
        return JSON.parse(m[0]);
      }
      throw new OllamaError("Il modello non ha restituito JSON valido.");
    }
  }
}

function normalize(message) {
  const msg = {
    role: "assistant",
    content: stripThinking(message?.content || ""),
  };
  const calls = (message?.tool_calls || [])
    .map(c => {
      let args = c.function?.arguments ?? {};
      if (typeof args == "string") {
        try {
          args = JSON.parse(args);
        } catch (e) {
          args = {};
        }
      }
      return { function: { name: c.function?.name, arguments: args } };
    })
    .filter(c => c.function.name);
  if (calls.length) {
    msg.tool_calls = calls;
  }
  return msg;
}

/** Some models leak <think>…</think> blocks into content. */
export function stripThinking(text) {
  return text.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
}
