#!/usr/bin/env node
import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";

const host = process.env.HOST || "127.0.0.1";
const port = Number(process.env.PORT || 18989);
const proxyVersion = "1.3.1";
const upstreamBaseUrl = new URL(
  process.env.AGENTROUTER_BASE_URL || "https://agentrouter.org"
);
const apiKey = process.env.AGENTROUTER_API_KEY;
const claudeCodeVersion = process.env.CLAUDE_CODE_VERSION || "2.1.197";
const defaultModel = process.env.AGENTROUTER_MODEL || "claude-opus-4-8";

/**
 * Models advertised to Kilo via GET /v1/models.
 * protocol: "anthropic" → upstream /v1/messages
 *           "openai"    → upstream /v1/chat/completions
 *
 * Extra models can be added via AGENTROUTER_EXTRA_MODELS as:
 *   id:protocol:display,id2:protocol:display
 * e.g. "my-model:openai:My Model,other:anthropic:Other"
 */
const supportedModels = [
  ["claude-opus-4-8", "anthropic", "Claude Opus 4.8 via AgentRouter"],
  ["claude-opus-4-7", "anthropic", "Claude Opus 4.7 via AgentRouter"],
  ["claude-opus-4-6", "anthropic", "Claude Opus 4.6 via AgentRouter"],
  ["kimi-k3", "openai", "Kimi K3 via AgentRouter"],
  ["gpt-5.6-sol", "openai", "GPT 5.6 Sol via AgentRouter"],
  ["gpt-5.5", "openai", "GPT 5.5 via AgentRouter"],
  ["glm-5.2", "openai", "GLM 5.2 via AgentRouter"]
];

for (const raw of String(process.env.AGENTROUTER_EXTRA_MODELS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean)) {
  const [id, protocol = "openai", display] = raw.split(":");
  if (!id) continue;
  const proto = protocol === "anthropic" ? "anthropic" : "openai";
  supportedModels.push([id, proto, display || `${id} via AgentRouter`]);
}

const betaHeader = [
  "claude-code-20250219",
  "interleaved-thinking-2025-05-14",
  "thinking-token-count-2026-05-13",
  "context-management-2025-06-27",
  "prompt-caching-scope-2026-01-05",
  "advisor-tool-2026-03-01",
  "effort-2025-11-24",
  "web-search-2025-03-05"
].join(",");

if (!apiKey) {
  console.error("AGENTROUTER_API_KEY is required.");
  process.exit(1);
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body)
  });
  res.end(body);
}

function sendProxyError(res, error) {
  if (res.headersSent) {
    res.destroy(error);
    return;
  }

  sendJson(res, 502, {
    type: "error",
    error: {
      type: "agentrouter_proxy_error",
      message: error instanceof Error ? error.message : String(error)
    }
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 100 * 1024 * 1024) {
        reject(new Error("Request body is larger than 100 MB."));
        req.destroy();
      }
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

/** Resolve upstream protocol for a model id. */
function resolveModelProtocol(modelId) {
  const id = String(modelId || "").trim();
  if (!id) return "openai";

  const known = supportedModels.find(([mid]) => mid === id);
  if (known) return known[1];

  // Heuristic for unlisted models
  const lower = id.toLowerCase();
  if (
    lower.startsWith("claude") ||
    lower.includes("anthropic") ||
    lower.startsWith("opus") ||
    lower.startsWith("sonnet") ||
    lower.startsWith("haiku")
  ) {
    return "anthropic";
  }
  return "openai";
}

function modelList() {
  const models = [...supportedModels];
  if (!models.some(([id]) => id === defaultModel)) {
    models.unshift([
      defaultModel,
      resolveModelProtocol(defaultModel),
      `${defaultModel} via AgentRouter`
    ]);
  }

  return {
    object: "list",
    data: models.map(([id, protocol, displayName]) => ({
      id,
      object: "model",
      created: 0,
      owned_by: "agentrouter",
      type: "model",
      display_name: displayName,
      // Nonstandard hint for debugging / future clients
      protocol
    })),
    has_more: false,
    first_id: models[0][0],
    last_id: models[models.length - 1][0]
  };
}

function buildUpstreamPath(pathname, search = "") {
  let path = pathname;
  if (upstreamBaseUrl.pathname !== "/") {
    path = `${upstreamBaseUrl.pathname.replace(/\/$/, "")}${path}`;
  }

  const target = new URL(`${path}${search}`, upstreamBaseUrl);
  if (pathname === "/v1/messages" && !target.searchParams.has("beta")) {
    target.searchParams.set("beta", "true");
  }
  return `${target.pathname}${target.search}`;
}

function safeUpstreamHeaders(sourceHeaders, bodyLength, wantsStream, protocol) {
  const headers = {
    "user-agent": `claude-cli/${claudeCodeVersion} (external, sdk-cli)`,
    "x-stainless-lang": "js",
    "x-stainless-package-version": "0.94.0",
    "x-stainless-os": "MacOS",
    "x-stainless-arch": "arm64",
    "x-stainless-runtime": "node",
    "x-stainless-runtime-version": "v24.3.0",
    "x-app": "cli",
    "x-claude-code-session-id": crypto.randomUUID(),
    authorization: `Bearer ${apiKey}`,
    "content-type": sourceHeaders["content-type"] || "application/json",
    accept: wantsStream
      ? "text/event-stream"
      : sourceHeaders.accept || "application/json",
    "content-length": bodyLength
  };

  if (protocol === "anthropic") {
    headers["anthropic-version"] =
      sourceHeaders["anthropic-version"] || "2023-06-01";
    headers["anthropic-beta"] = betaHeader;
  }

  return headers;
}

function requestUpstream(req, upstreamPathname, body, wantsStream, protocol, onResponse) {
  const transport = upstreamBaseUrl.protocol === "http:" ? http : https;
  const path = buildUpstreamPath(upstreamPathname, "");
  const upstream = transport.request(
    {
      protocol: upstreamBaseUrl.protocol,
      hostname: upstreamBaseUrl.hostname,
      port: upstreamBaseUrl.port || undefined,
      path,
      method: req.method,
      headers: safeUpstreamHeaders(
        req.headers,
        Buffer.byteLength(body),
        wantsStream,
        protocol
      ),
      timeout: 180000
    },
    onResponse
  );

  upstream.on("timeout", () => {
    upstream.destroy(new Error("AgentRouter request timed out."));
  });
  upstream.end(body);
  return upstream;
}

function stripHopByHopHeaders(source) {
  const headers = { ...source };
  delete headers.connection;
  delete headers["content-length"];
  delete headers["transfer-encoding"];
  return headers;
}

function sseFrameData(frame) {
  return frame
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trimStart())
    .join("\n");
}

function shouldDropSseFrame(frame) {
  const eventName =
    frame
      .split(/\r?\n/)
      .find((line) => line.startsWith("event:"))
      ?.slice(6)
      .trim() || "";
  const data = sseFrameData(frame);

  if (!data || data === "[DONE]") return false;

  try {
    const payload = JSON.parse(data);
    if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
      return true;
    }

    const shape = String(payload.object || payload.type || eventName)
      .toLowerCase()
      .replaceAll(".", "")
      .replaceAll("_", "")
      .replaceAll("-", "");
    return shape === "billingsummary";
  } catch {
    return false;
  }
}

function filterSseStream(upstreamRes, res) {
  let buffer = "";
  upstreamRes.setEncoding("utf8");

  upstreamRes.on("data", (chunk) => {
    buffer += chunk;

    while (true) {
      const separator = buffer.match(/\r?\n\r?\n/);
      if (!separator || separator.index === undefined) break;

      const end = separator.index;
      const separatorText = separator[0];
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + separatorText.length);

      if (!shouldDropSseFrame(frame)) {
        res.write(frame);
        res.write(separatorText);
      }
    }
  });

  upstreamRes.on("end", () => {
    if (buffer && !shouldDropSseFrame(buffer)) res.write(buffer);
    res.end();
  });
  upstreamRes.on("error", (error) => res.destroy(error));
}

function parseSseEvents(buffer, onEvent) {
  while (true) {
    const separator = buffer.match(/\r?\n\r?\n/);
    if (!separator || separator.index === undefined) return buffer;

    const frame = buffer.slice(0, separator.index);
    buffer = buffer.slice(separator.index + separator[0].length);

    if (shouldDropSseFrame(frame)) continue;

    let event = "message";
    const dataLines = [];
    for (const line of frame.split(/\r?\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }

    const data = dataLines.join("\n");
    if (data && data !== "[DONE]") onEvent(event, data);
  }
}

// --- Content / message conversion helpers ---

function contentToText(content) {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return String(content);

  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (!part || typeof part !== "object") return "";
      if (part.type === "text" || part.type === "input_text" || part.type === "output_text") {
        return part.text || "";
      }
      if (part.type === "image_url") {
        return "[image]";
      }
      if (part.type === "image" && part.source) {
        return "[image]";
      }
      if (part.type === "tool_use") {
        return `[tool_use ${part.name || ""}]`;
      }
      if (part.type === "tool_result") {
        return typeof part.content === "string"
          ? part.content
          : JSON.stringify(part.content ?? "");
      }
      return part.text || "";
    })
    .join("");
}

function openAiMessagesToAnthropic(payload) {
  const systemParts = [];
  const messages = [];

  for (const msg of payload.messages || []) {
    const role = msg.role;
    if (role === "system" || role === "developer") {
      systemParts.push(contentToText(msg.content));
      continue;
    }
    if (role === "assistant" || role === "user") {
      messages.push({
        role: role === "assistant" ? "assistant" : "user",
        content: contentToText(msg.content)
      });
      continue;
    }
    if (role === "tool") {
      messages.push({
        role: "user",
        content: contentToText(msg.content)
      });
    }
  }

  // Anthropic requires alternating user/assistant and starting with user.
  // Collapse consecutive same-role messages.
  const collapsed = [];
  for (const m of messages) {
    if (!collapsed.length || collapsed[collapsed.length - 1].role !== m.role) {
      collapsed.push({ ...m });
    } else {
      collapsed[collapsed.length - 1].content += `\n${m.content}`;
    }
  }
  if (collapsed.length && collapsed[0].role !== "user") {
    collapsed.unshift({ role: "user", content: "(continue)" });
  }

  const out = {
    model: payload.model,
    max_tokens:
      payload.max_tokens ||
      payload.max_completion_tokens ||
      4096,
    messages: collapsed,
    stream: payload.stream === true
  };

  if (systemParts.length) {
    out.system = systemParts.join("\n\n");
  }
  if (payload.temperature != null) out.temperature = payload.temperature;
  if (payload.top_p != null) out.top_p = payload.top_p;
  if (payload.stop != null) {
    out.stop_sequences = Array.isArray(payload.stop)
      ? payload.stop
      : [payload.stop];
  }

  return out;
}

function anthropicToOpenAiMessages(payload) {
  const messages = [];
  if (payload.system) {
    const systemText =
      typeof payload.system === "string"
        ? payload.system
        : contentToText(payload.system);
    if (systemText) {
      messages.push({ role: "system", content: systemText });
    }
  }
  for (const msg of payload.messages || []) {
    messages.push({
      role: msg.role === "assistant" ? "assistant" : "user",
      content: contentToText(msg.content)
    });
  }

  const out = {
    model: payload.model,
    messages,
    stream: payload.stream === true
  };
  if (payload.max_tokens != null) out.max_tokens = payload.max_tokens;
  if (payload.temperature != null) out.temperature = payload.temperature;
  if (payload.top_p != null) out.top_p = payload.top_p;
  if (payload.stop_sequences != null) out.stop = payload.stop_sequences;

  return out;
}

function anthropicMessageToOpenAiCompletion(message, requestedModel) {
  const text = contentToText(message.content);
  return {
    id: message.id || `chatcmpl_${crypto.randomUUID().replaceAll("-", "")}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: message.model || requestedModel || defaultModel,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: text },
        finish_reason:
          message.stop_reason === "max_tokens" ? "length" : "stop"
      }
    ],
    usage: {
      prompt_tokens: message.usage?.input_tokens ?? 0,
      completion_tokens: message.usage?.output_tokens ?? 0,
      total_tokens:
        (message.usage?.input_tokens ?? 0) +
        (message.usage?.output_tokens ?? 0)
    }
  };
}

function openAiCompletionToAnthropicMessage(completion, requestedModel) {
  const choice = completion.choices?.[0] || {};
  const content = choice.message?.content ?? choice.text ?? "";
  return {
    id: completion.id || `msg_proxy_${crypto.randomUUID().replaceAll("-", "")}`,
    type: "message",
    role: "assistant",
    model: completion.model || requestedModel || defaultModel,
    content: [{ type: "text", text: String(content) }],
    stop_reason:
      choice.finish_reason === "length" ? "max_tokens" : "end_turn",
    stop_sequence: null,
    usage: {
      input_tokens: completion.usage?.prompt_tokens ?? 0,
      output_tokens: completion.usage?.completion_tokens ?? 0
    }
  };
}

function applyAnthropicSsePayload(state, payload) {
  switch (payload.type) {
    case "message_start":
      state.message = payload.message;
      break;
    case "content_block_start":
      state.blocks[payload.index] = payload.content_block || {
        type: "text",
        text: ""
      };
      break;
    case "content_block_delta": {
      const block = state.blocks[payload.index] || { type: "text", text: "" };
      const delta = payload.delta || {};
      if (delta.type === "text_delta") {
        block.type = "text";
        block.text = `${block.text || ""}${delta.text || ""}`;
      } else if (delta.type === "thinking_delta") {
        block.type = "thinking";
        block.thinking = `${block.thinking || ""}${delta.thinking || ""}`;
      } else if (delta.type === "signature_delta") {
        block.signature = delta.signature;
      } else if (delta.type === "input_json_delta") {
        block.partial_json = `${block.partial_json || ""}${delta.partial_json || ""}`;
      }
      state.blocks[payload.index] = block;
      break;
    }
    case "message_delta":
      state.stopReason = payload.delta?.stop_reason || state.stopReason;
      state.stopSequence = payload.delta?.stop_sequence || state.stopSequence;
      state.usage = { ...state.usage, ...(payload.usage || {}) };
      break;
    case "error":
      state.error = payload.error || payload;
      break;
    default:
      break;
  }
}

function buildCollectedAnthropicMessage(state, requestedModel) {
  const message = state.message || {};
  return {
    id: message.id || `msg_proxy_${crypto.randomUUID().replaceAll("-", "")}`,
    type: "message",
    role: message.role || "assistant",
    model: message.model || requestedModel || defaultModel,
    content: state.blocks.filter(Boolean),
    stop_reason: state.stopReason || message.stop_reason || "end_turn",
    stop_sequence: state.stopSequence ?? message.stop_sequence ?? null,
    usage: {
      ...(message.usage || {}),
      ...(state.usage || {})
    }
  };
}

function writeOpenAiSseChunk(res, chunk) {
  res.write(`data: ${JSON.stringify(chunk)}\n\n`);
}

function writeAnthropicSseEvent(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/** Stream Anthropic upstream → OpenAI SSE for Kilo OpenAI-compatible client. */
function streamAnthropicAsOpenAi(req, res, anthropicPayload) {
  const upstreamBody = JSON.stringify({ ...anthropicPayload, stream: true });
  const completionId = `chatcmpl_${crypto.randomUUID().replaceAll("-", "")}`;
  const model = anthropicPayload.model || defaultModel;
  let sentRole = false;

  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive"
  });

  const upstream = requestUpstream(
    req,
    "/v1/messages",
    upstreamBody,
    true,
    "anthropic",
    (upstreamRes) => {
      if ((upstreamRes.statusCode || 500) >= 400) {
        let raw = "";
        upstreamRes.setEncoding("utf8");
        upstreamRes.on("data", (c) => {
          raw += c;
        });
        upstreamRes.on("end", () => {
          // Already committed SSE headers; emit error-ish finish.
          writeOpenAiSseChunk(res, {
            id: completionId,
            object: "chat.completion.chunk",
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [
              {
                index: 0,
                delta: { content: raw || `upstream error ${upstreamRes.statusCode}` },
                finish_reason: "stop"
              }
            ]
          });
          res.write("data: [DONE]\n\n");
          res.end();
        });
        return;
      }

      let buffer = "";
      upstreamRes.setEncoding("utf8");
      upstreamRes.on("data", (chunk) => {
        buffer += chunk;
        buffer = parseSseEvents(buffer, (_event, data) => {
          let payload;
          try {
            payload = JSON.parse(data);
          } catch {
            return;
          }

          if (payload.type === "content_block_delta") {
            const delta = payload.delta || {};
            if (delta.type === "text_delta" && delta.text) {
              const piece = { role: undefined, content: delta.text };
              if (!sentRole) {
                piece.role = "assistant";
                sentRole = true;
              }
              writeOpenAiSseChunk(res, {
                id: completionId,
                object: "chat.completion.chunk",
                created: Math.floor(Date.now() / 1000),
                model,
                choices: [{ index: 0, delta: piece, finish_reason: null }]
              });
            }
          } else if (payload.type === "message_delta") {
            const reason =
              payload.delta?.stop_reason === "max_tokens" ? "length" : "stop";
            writeOpenAiSseChunk(res, {
              id: completionId,
              object: "chat.completion.chunk",
              created: Math.floor(Date.now() / 1000),
              model,
              choices: [{ index: 0, delta: {}, finish_reason: reason }]
            });
          }
        });
      });
      upstreamRes.on("end", () => {
        res.write("data: [DONE]\n\n");
        res.end();
      });
      upstreamRes.on("error", (error) => res.destroy(error));
    }
  );
  upstream.on("error", (error) => sendProxyError(res, error));
}

/** Stream OpenAI upstream → Anthropic SSE for Kilo Anthropic client. */
function streamOpenAiAsAnthropic(req, res, openAiPayload) {
  const upstreamBody = JSON.stringify({ ...openAiPayload, stream: true });
  const msgId = `msg_proxy_${crypto.randomUUID().replaceAll("-", "")}`;
  const model = openAiPayload.model || defaultModel;
  let started = false;
  let blockStarted = false;

  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive"
  });

  const upstream = requestUpstream(
    req,
    "/v1/chat/completions",
    upstreamBody,
    true,
    "openai",
    (upstreamRes) => {
      if ((upstreamRes.statusCode || 500) >= 400) {
        let raw = "";
        upstreamRes.setEncoding("utf8");
        upstreamRes.on("data", (c) => {
          raw += c;
        });
        upstreamRes.on("end", () => {
          writeAnthropicSseEvent(res, "error", {
            type: "error",
            error: {
              type: "api_error",
              message: raw || `upstream error ${upstreamRes.statusCode}`
            }
          });
          res.end();
        });
        return;
      }

      let buffer = "";
      upstreamRes.setEncoding("utf8");
      upstreamRes.on("data", (chunk) => {
        buffer += chunk;
        buffer = parseSseEvents(buffer, (_event, data) => {
          if (data === "[DONE]") return;
          let payload;
          try {
            payload = JSON.parse(data);
          } catch {
            return;
          }

          if (!started) {
            started = true;
            writeAnthropicSseEvent(res, "message_start", {
              type: "message_start",
              message: {
                id: msgId,
                type: "message",
                role: "assistant",
                model,
                content: [],
                usage: { input_tokens: 0, output_tokens: 0 }
              }
            });
          }

          const delta = payload.choices?.[0]?.delta || {};
          const text = delta.content;
          if (text) {
            if (!blockStarted) {
              blockStarted = true;
              writeAnthropicSseEvent(res, "content_block_start", {
                type: "content_block_start",
                index: 0,
                content_block: { type: "text", text: "" }
              });
            }
            writeAnthropicSseEvent(res, "content_block_delta", {
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text }
            });
          }

          const finish = payload.choices?.[0]?.finish_reason;
          if (finish) {
            if (blockStarted) {
              writeAnthropicSseEvent(res, "content_block_stop", {
                type: "content_block_stop",
                index: 0
              });
            }
            writeAnthropicSseEvent(res, "message_delta", {
              type: "message_delta",
              delta: {
                stop_reason: finish === "length" ? "max_tokens" : "end_turn",
                stop_sequence: null
              },
              usage: { output_tokens: 0 }
            });
            writeAnthropicSseEvent(res, "message_stop", {
              type: "message_stop"
            });
          }
        });
      });
      upstreamRes.on("end", () => {
        if (!started) {
          writeAnthropicSseEvent(res, "message_start", {
            type: "message_start",
            message: {
              id: msgId,
              type: "message",
              role: "assistant",
              model,
              content: [],
              usage: { input_tokens: 0, output_tokens: 0 }
            }
          });
          writeAnthropicSseEvent(res, "message_stop", { type: "message_stop" });
        }
        res.end();
      });
      upstreamRes.on("error", (error) => res.destroy(error));
    }
  );
  upstream.on("error", (error) => sendProxyError(res, error));
}

function collectAnthropicStreamingResponse(req, res, clientPayload, respondAs) {
  const anthropicPayload =
    respondAs === "openai"
      ? openAiMessagesToAnthropic(clientPayload)
      : clientPayload;
  const upstreamBody = JSON.stringify({ ...anthropicPayload, stream: true });
  const state = {
    message: null,
    blocks: [],
    usage: {},
    stopReason: null,
    stopSequence: null,
    error: null
  };
  let buffer = "";
  let rawBody = "";

  const upstream = requestUpstream(
    req,
    "/v1/messages",
    upstreamBody,
    true,
    "anthropic",
    (upstreamRes) => {
      upstreamRes.setEncoding("utf8");
      upstreamRes.on("data", (chunk) => {
        rawBody += chunk;
        buffer += chunk;
        buffer = parseSseEvents(buffer, (_event, data) => {
          try {
            applyAnthropicSsePayload(state, JSON.parse(data));
          } catch {
            // handled after stream ends
          }
        });
      });
      upstreamRes.on("end", () => {
        if ((upstreamRes.statusCode || 500) >= 400) {
          res.writeHead(upstreamRes.statusCode || 502, {
            "content-type":
              upstreamRes.headers["content-type"] || "application/json"
          });
          res.end(rawBody);
          return;
        }
        if (state.error) {
          sendJson(res, 502, { type: "error", error: state.error });
          return;
        }
        const anthropicMsg = buildCollectedAnthropicMessage(
          state,
          clientPayload.model
        );
        if (respondAs === "openai") {
          sendJson(
            res,
            200,
            anthropicMessageToOpenAiCompletion(anthropicMsg, clientPayload.model)
          );
        } else {
          sendJson(res, 200, anthropicMsg);
        }
      });
    }
  );
  upstream.on("error", (error) => sendProxyError(res, error));
}

function collectOpenAiResponse(req, res, clientPayload, respondAs) {
  const openAiPayload =
    respondAs === "anthropic"
      ? anthropicToOpenAiMessages(clientPayload)
      : clientPayload;
  const wantsStream = false;
  const upstreamBody = JSON.stringify({ ...openAiPayload, stream: false });

  const upstream = requestUpstream(
    req,
    "/v1/chat/completions",
    upstreamBody,
    wantsStream,
    "openai",
    (upstreamRes) => {
      let raw = "";
      upstreamRes.setEncoding("utf8");
      upstreamRes.on("data", (c) => {
        raw += c;
      });
      upstreamRes.on("end", () => {
        if ((upstreamRes.statusCode || 500) >= 400) {
          res.writeHead(upstreamRes.statusCode || 502, {
            "content-type":
              upstreamRes.headers["content-type"] || "application/json"
          });
          res.end(raw);
          return;
        }
        let completion;
        try {
          completion = JSON.parse(raw);
        } catch (error) {
          sendProxyError(res, error);
          return;
        }
        if (respondAs === "anthropic") {
          sendJson(
            res,
            200,
            openAiCompletionToAnthropicMessage(completion, clientPayload.model)
          );
        } else {
          sendJson(res, 200, completion);
        }
      });
    }
  );
  upstream.on("error", (error) => sendProxyError(res, error));
}

function pipeRequest(req, res, upstreamPath, body, wantsStream, protocol) {
  const upstream = requestUpstream(
    req,
    upstreamPath,
    body,
    wantsStream,
    protocol,
    (upstreamRes) => {
      res.writeHead(
        upstreamRes.statusCode || 502,
        stripHopByHopHeaders(upstreamRes.headers)
      );

      if (wantsStream) {
        filterSseStream(upstreamRes, res);
      } else {
        upstreamRes.pipe(res);
      }
    }
  );
  upstream.on("error", (error) => sendProxyError(res, error));
}

const server = http.createServer(async (req, res) => {
  try {
    const requestUrl = new URL(
      req.url || "/",
      `http://${req.headers.host || `${host}:${port}`}`
    );

    if (requestUrl.pathname === "/health") {
      sendJson(res, 200, {
        ok: true,
        version: proxyVersion,
        models: supportedModels.map(([id, protocol]) => ({ id, protocol }))
      });
      return;
    }

    if (requestUrl.pathname === "/v1/models") {
      sendJson(res, 200, modelList());
      return;
    }

    const allowedPaths = new Set(["/v1/messages", "/v1/chat/completions"]);
    if (req.method !== "POST" || !allowedPaths.has(requestUrl.pathname)) {
      sendJson(res, 404, {
        type: "error",
        error: {
          type: "not_found",
          message:
            "Supported endpoints: POST /v1/messages, POST /v1/chat/completions, and GET /v1/models."
        }
      });
      return;
    }

    const body = await readBody(req);
    const payload = JSON.parse(body);
    const wantsStream = payload.stream === true;
    const modelProtocol = resolveModelProtocol(payload.model);
    const clientProtocol =
      requestUrl.pathname === "/v1/messages" ? "anthropic" : "openai";

    // --- Matching client + model protocol (native path) ---
    if (clientProtocol === "anthropic" && modelProtocol === "anthropic") {
      if (!wantsStream) {
        collectAnthropicStreamingResponse(req, res, payload, "anthropic");
      } else {
        pipeRequest(req, res, "/v1/messages", body, true, "anthropic");
      }
      return;
    }

    if (clientProtocol === "openai" && modelProtocol === "openai") {
      pipeRequest(req, res, "/v1/chat/completions", body, wantsStream, "openai");
      return;
    }

    // --- Auto-convert when Kilo provider API ≠ model family ---
    if (clientProtocol === "openai" && modelProtocol === "anthropic") {
      // Kilo OpenAI-compatible provider + Claude model
      const anthropicPayload = openAiMessagesToAnthropic(payload);
      if (wantsStream) {
        streamAnthropicAsOpenAi(req, res, anthropicPayload);
      } else {
        collectAnthropicStreamingResponse(req, res, payload, "openai");
      }
      return;
    }

    if (clientProtocol === "anthropic" && modelProtocol === "openai") {
      // Kilo Anthropic provider + Kimi/GPT model
      const openAiPayload = anthropicToOpenAiMessages(payload);
      if (wantsStream) {
        streamOpenAiAsAnthropic(req, res, openAiPayload);
      } else {
        collectOpenAiResponse(req, res, payload, "anthropic");
      }
      return;
    }

    sendProxyError(res, new Error("Unable to route request."));
  } catch (error) {
    sendProxyError(res, error);
  }
});

server.listen(port, host, () => {
  console.log(
    `Agent Router Proxy v${proxyVersion} listening on http://${host}:${port}`
  );
  console.log(
    "Models:",
    supportedModels.map(([id, p]) => `${id}(${p})`).join(", ")
  );
});
