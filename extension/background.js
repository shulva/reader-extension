const DEFAULT_SETTINGS = {
  bridgeUrl: "http://127.0.0.1:18765",
  translateModel: "agy:gemini-4-neon-low",
  explainModel: "agy:gemini-4-neon-medium",
  showFloatingBtn: true,
  modelCatalog: null,
};

const MENU_EXPLAIN_ID = "ai-reader-explain-term";
const MENU_EXPLAIN_IMAGE_ID = "ai-reader-explain-image";
const MENU_CAPTURE_REGION_ID = "ai-reader-capture-region";
const MENU_TRANSLATE_ID = "ai-reader-toggle-translate";

async function getSettings() {
  const stored = await chrome.storage.local.get(Object.keys(DEFAULT_SETTINGS));
  return { ...DEFAULT_SETTINGS, ...stored };
}

async function saveSettings(patch) {
  const next = { ...(await getSettings()), ...patch };
  await chrome.storage.local.set(next);
  // Notify active tabs so floating pill & model preferences stay in sync
  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) {
    if (tab.id && /^https?:\/\//i.test(tab.url || "")) {
      chrome.tabs.sendMessage(tab.id, { type: "SETTINGS_UPDATED", settings: next }).catch(() => {});
    }
  }
  return next;
}

function setupContextMenus() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_EXPLAIN_ID,
      title: '✨ 用 AI Reader 讲解「%s」技术要点',
      contexts: ["selection"],
    });
    chrome.contextMenus.create({
      id: MENU_EXPLAIN_IMAGE_ID,
      title: "🖼️ 用 AI Reader 讲解这张图",
      contexts: ["image"],
    });
    chrome.contextMenus.create({
      id: MENU_CAPTURE_REGION_ID,
      title: "✂️ 框选图片 / 图表让 AI 讲解",
      contexts: ["page", "image"],
    });
    chrome.contextMenus.create({
      id: MENU_TRANSLATE_ID,
      title: "🌐 AI Reader：翻译 / 切换中英文",
      contexts: ["page"],
    });
  });
}

chrome.runtime.onInstalled.addListener(() => {
  setupContextMenus();
});

chrome.runtime.onStartup.addListener(() => {
  setupContextMenus();
});

async function ensureContentScript(tabId) {
  try {
    await chrome.tabs.sendMessage(tabId, { type: "PING" });
    return true;
  } catch {
    try {
      await chrome.scripting.insertCSS({ target: { tabId }, files: ["content.css"] });
      await chrome.scripting.executeScript({ target: { tabId }, files: ["vendor/katex/katex.min.js", "content.js"] });
      return true;
    } catch (err) {
      console.warn("[AI Reader] Failed to inject content script:", err);
      return false;
    }
  }
}

async function sendToTab(tabId, message) {
  const ok = await ensureContentScript(tabId);
  if (!ok) {
    return { ok: false, error: "当前页面不支持注入插件脚本（如 chrome:// 系统页面）。" };
  }
  return chrome.tabs.sendMessage(tabId, message);
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (!tab?.id) return;
  if (info.menuItemId === MENU_EXPLAIN_ID) {
    const term = (info.selectionText || "").trim();
    if (!term) return;
    await sendToTab(tab.id, { type: "EXPLAIN_SELECTION", term });
  } else if (info.menuItemId === MENU_EXPLAIN_IMAGE_ID) {
    await sendToTab(tab.id, {
      type: "EXPLAIN_IMAGE",
      srcUrl: info.srcUrl || "",
    });
  } else if (info.menuItemId === MENU_CAPTURE_REGION_ID) {
    await sendToTab(tab.id, { type: "START_REGION_CAPTURE" });
  } else if (info.menuItemId === MENU_TRANSLATE_ID) {
    await sendToTab(tab.id, { type: "TOGGLE_OR_TRANSLATE" });
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command === "toggle-translate") {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.id) {
      await sendToTab(tab.id, { type: "TOGGLE_OR_TRANSLATE" });
    }
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    if (msg.type === "GET_SETTINGS") {
      sendResponse({ ok: true, settings: await getSettings() });
      return;
    }
    if (msg.type === "SAVE_SETTINGS") {
      const settings = await saveSettings(msg.patch || {});
      sendResponse({ ok: true, settings });
      return;
    }
    if (msg.type === "CAPTURE_VISIBLE_TAB") {
      try {
        const winId = sender?.tab?.windowId ?? undefined;
        const dataUrl = await chrome.tabs.captureVisibleTab(winId, { format: "png" });
        sendResponse({ ok: true, dataUrl });
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || "截屏失败，请确认当前页面支持截屏权限。" });
      }
      return;
    }
    if (msg.type === "CHECK_HEALTH") {
      const settings = await getSettings();
      const url = (msg.bridgeUrl || settings.bridgeUrl).replace(/\/+$/, "");
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 4000);
        const resp = await fetch(`${url}/health`, { signal: controller.signal });
        clearTimeout(timer);
        if (!resp.ok) {
          sendResponse({ ok: false, error: `HTTP ${resp.status}` });
          return;
        }
        const data = await resp.json();
        if (data?.model_catalog?.groups?.length) {
          await saveSettings({ modelCatalog: data.model_catalog });
        }
        sendResponse({ ok: Boolean(data.ok), data });
      } catch (err) {
        sendResponse({
          ok: false,
          error: err?.name === "AbortError" ? "连接超时" : (err?.message || "无法连接本地桥接服务"),
        });
      }
      return;
    }
    if (msg.type === "FETCH_MODELS") {
      const settings = await getSettings();
      const url = (msg.bridgeUrl || settings.bridgeUrl).replace(/\/+$/, "");
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 16000);
        const suffix = msg.refresh ? "?refresh=1" : "";
        const resp = await fetch(`${url}/api/models${suffix}`, { signal: controller.signal });
        clearTimeout(timer);
        if (!resp.ok) {
          sendResponse({ ok: false, error: `HTTP ${resp.status}` });
          return;
        }
        const data = await resp.json();
        if (data?.model_catalog?.groups?.length) {
          await saveSettings({ modelCatalog: data.model_catalog });
        }
        sendResponse({ ok: true, catalog: data.model_catalog });
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || "获取模型列表失败" });
      }
      return;
    }
    if (msg.type === "RELAY_TO_ACTIVE_TAB") {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id) {
        sendResponse({ ok: false, error: "未找到当前活动标签页" });
        return;
      }
      try {
        const res = await sendToTab(tab.id, msg.payload);
        sendResponse(res || { ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || String(err) });
      }
      return;
    }
    sendResponse({ ok: false, error: "Unknown message type" });
  })();
  return true;
});

async function streamSSEToPort(port, endpoint, payload) {
  const settings = await getSettings();
  const baseUrl = settings.bridgeUrl.replace(/\/+$/, "");
  const controller = new AbortController();
  let closed = false;
  let sawTerminalEvent = false;

  // Keep MV3 Service Worker alive while waiting on long-running LLM thinking/streaming
  const keepAliveTimer = setInterval(() => {
    if (closed) return;
    try {
      chrome.runtime.getPlatformInfo(() => {});
    } catch {}
  }, 15000);

  const cleanup = () => {
    clearInterval(keepAliveTimer);
  };

  const abort = () => {
    closed = true;
    cleanup();
    try {
      controller.abort();
    } catch {}
  };

  port.onDisconnect.addListener(abort);
  port.onMessage.addListener((m) => {
    if (!m) return;
    if (m.type === "CANCEL") {
      abort();
    } else if (m.type === "PING") {
      safePost({ event: "pong", data: { ts: Date.now() } });
    }
  });

  const safePost = (obj) => {
    if (closed) return;
    if (obj && (obj.event === "done" || obj.event === "error")) {
      sawTerminalEvent = true;
    }
    try {
      port.postMessage(obj);
    } catch {
      abort();
    }
  };

  const emitBlock = (block) => {
    if (!block || !block.trim()) return;
    let eventName = "message";
    const dataLines = [];
    for (const rawLine of block.split(/\r?\n/)) {
      if (rawLine.startsWith("event:")) {
        eventName = rawLine.slice(6).trim();
      } else if (rawLine.startsWith("data:")) {
        dataLines.push(rawLine.slice(5).trim());
      }
    }
    if (dataLines.length > 0) {
      const rawData = dataLines.join("\n");
      try {
        safePost({ event: eventName, data: JSON.parse(rawData) });
      } catch {
        safePost({ event: eventName, data: { raw: rawData } });
      }
    }
  };

  try {
    const resp = await fetch(`${baseUrl}${endpoint}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    if (!resp.ok) {
      const errText = await resp.text().catch(() => "");
      safePost({ event: "error", data: { error: `桥接服务返回 HTTP ${resp.status}: ${errText}` } });
      return;
    }

    if (!resp.body) {
      safePost({ event: "error", data: { error: "桥接服务响应流为空" } });
      return;
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";

    while (!closed) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let match;
      while ((match = /\r?\n\r?\n/.exec(buffer)) !== null) {
        const block = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        emitBlock(block);
      }
    }

    if (!closed) {
      buffer += decoder.decode();
      if (buffer.trim()) {
        emitBlock(buffer);
      }
      if (!sawTerminalEvent) {
        safePost({ event: "error", data: { error: "本地桥接服务流意外中断，未收到完成信号，请重试。" } });
      }
    }
  } catch (err) {
    if (!closed && err?.name !== "AbortError") {
      const msg =
        err?.message?.includes("Failed to fetch")
          ? `无法连接本地桥接服务 (${baseUrl})，请先运行 bridge/start_bridge.sh start`
          : err?.message || String(err);
      safePost({ event: "error", data: { error: msg } });
    }
  } finally {
    cleanup();
    if (!closed) {
      try {
        port.disconnect();
      } catch {}
    }
  }
}

chrome.runtime.onConnect.addListener((port) => {
  const endpointMap = {
    "neon-translate-stream": "/api/translate-stream",
    "neon-explain-stream": "/api/explain",
    "neon-explain-image-stream": "/api/explain-image",
  };
  const endpoint = endpointMap[port.name];
  if (endpoint) {
    let started = false;
    port.onMessage.addListener((msg) => {
      if (!started && msg && msg.type === "START") {
        started = true;
        streamSSEToPort(port, endpoint, msg.payload || {});
      }
    });
  }
});
