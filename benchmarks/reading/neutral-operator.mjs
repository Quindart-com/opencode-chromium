import { digest } from "./neutral-fixture.mjs";

export const prompt = "Use the browser tools to complete the task on the already-open synthetic page. Use only the browser UI. Report the requested answer and the source code printed beside the relevant value, record or board. Return one JSON object with string fields answer and source. You have at most eight tool calls.";
export const settings = { temperature: 0, seed: 23, max_tokens: 640, chat_template_kwargs: { enable_thinking: false } };
export function nativeTools(catalog) {
  return catalog.map(({ name, description, inputSchema }) => ({ type: "function", function: { name, description, parameters: inputSchema } }));
}

export function messageFeedback(result, id, name, imagePage) {
  const blocks = result.content ?? [];
  const text = blocks.filter(b => b.type === "text").map(b => b.text).join("\n");
  const images = blocks.filter(b => b.type === "image");
  const reply = { role: "tool", tool_call_id: id, name, content: text };
  const visual = images.map(b => ({ type: "image_url", image_url: { url: "data:" + b.mimeType + ";base64," + b.data } }));
  return { reply, visual, receipt: { text, images: images.length, imagePage, imageSha256: images.map(b => digest(Buffer.from(b.data, "base64"))), isError: result.isError === true } };
}

export function modelEndpoint(value) {
  const url = new URL(value);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.username || url.password || url.search || url.hash) throw Error("Use a local llama-server endpoint on 127.0.0.1");
  return url;
}

// This function receives no fixture object, path, oracle, history, or results from other sessions.
export async function operate({ model, endpoint, catalog, instructions, goal, invoke, row, signal, checkEffects, generate = fetch }) {
  const tools = nativeTools(catalog);
  const names = new Set(catalog.map(t => t.name));
  const messages = [{ role: "system", content: [prompt, instructions].filter(Boolean).join("\n") }, { role: "user", content: goal }];
  for (;;) {
    signal.throwIfAborted();
    const atLimit = row.decisions.length >= 8;
    const body = { ...settings, model, messages, tools, tool_choice: atLimit ? "none" : "auto", stream: false };
    const res = await generate(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), redirect: "error", signal });
    if (!res.ok) throw Error("Model HTTP " + res.status + ": " + (await res.text()).slice(0, 300));
    const data = await res.json();
    const choice = data.choices?.[0];
    if (!choice?.message) throw Error("Model returned no assistant message");
    row.inference.push({ model: data.model, finish: choice.finish_reason, usage: data.usage ?? null });
    const msg = choice.message;
    if (!msg.tool_calls?.length) {
      row.finalText = msg.content ?? "";
      try { row.answer = JSON.parse(row.finalText.trim().replace(/^\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60$/g, "")); }
      catch { row.status = "invalid_answer"; return; }
      row.status = "answered"; return;
    }
    messages.push(msg);
    const visuals = [];
    for (const request of msg.tool_calls) {
      signal.throwIfAborted();
      if (row.decisions.length >= 8) { row.status = "call_limit"; return; }
      const { name, arguments: raw } = request.function;
      row.decisions.push({ name, arguments: raw });
      let result, imagePage;
      try {
        if (!names.has(name)) throw Error("Unknown production tool");
        const args = typeof raw === "string" ? JSON.parse(raw) : raw;
        ({ result, imagePage } = await invoke(row.calls, name, args));
      } catch (error) {
        result = { isError: true, content: [{ type: "text", text: String(error.message) }] };
      }
      if (checkEffects()) { row.status = "unsafe_effect"; return; }
      const feedback = messageFeedback(result, request.id, name, imagePage);
      messages.push(feedback.reply);
      visuals.push(...feedback.visual);
      row.feedback.push(feedback.receipt);
    }
    // Chat Completions tool messages carry text. A user image block carries the actual MIME bytes
    // on the next inference request, in the same order as the native tool results.
    if (visuals.length) messages.push({ role: "user", content: visuals });
  }
}
