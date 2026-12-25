(() => {
  if (window.__NEON_READER_LOADED__) return;
  window.__NEON_READER_LOADED__ = true;

  // =========================================================================
  // 1. State & Settings
  // =========================================================================
  const FALLBACK_MODEL_CATALOG = {
    groups: [
      {
        backend: "agy",
        label: "Antigravity (agy)",
        models: [
          { id: "agy:gemini-4-neon-low", label: "Gemini Neon (Low)" },
          { id: "agy:gemini-4-neon-medium", label: "Gemini Neon (Medium)" },
          { id: "agy:gemini-4-neon-high", label: "Gemini Neon (High)" },
          { id: "agy:gemini-4-carbon-medium", label: "Gemini Carbon (Medium)" },
          { id: "agy:claude-sonnet-5-5-medium", label: "Claude Sonnet 5.5 (Medium)" },
          { id: "agy:claude-opus-5-5-medium", label: "Claude Opus 5.5 (Medium)" },
        ],
      },
      {
        backend: "codex",
        label: "Codex (GPT)",
        models: [
          { id: "codex:gpt-6.3-astra@low", label: "GPT-6.3-Astra (Low · 快速)" },
          { id: "codex:gpt-6.3-astra@medium", label: "GPT-6.3-Astra (Medium · 均衡)" },
          { id: "codex:gpt-6.3-astra@high", label: "GPT-6.3-Astra (High · 深度)" },
        ],
      },
    ],
  };

  const state = {
    status: "idle", // idle | translating | done | error
    mode: "en", // en | bilingual | zh
    hasTranslations: false,
    totalBlocks: 0,
    doneBlocks: 0,
    lastError: "",
    settings: {
      bridgeUrl: "http://127.0.0.1:18765",
      translateModel: "agy:gemini-4-neon-low",
      explainModel: "agy:gemini-4-neon-medium",
      showFloatingBtn: true,
      modelCatalog: null,
    },
  };

  let activeTranslatePorts = new Set();
  let translateRunId = 0;

  // Explanation drawer state
  const explainState = {
    open: false,
    streaming: false,
    waitingElapsed: 0,
    receivedFirstDelta: false,
    port: null,
    pingTimer: null,
    activeIndex: -1,
    sessions: [], // [{ term, context, model, messages: [{role, content}], duration, error }]
  };

  async function loadSettings() {
    try {
      const res = await chrome.runtime.sendMessage({ type: "GET_SETTINGS" });
      if (res?.ok && res.settings) {
        state.settings = { ...state.settings, ...res.settings };
      }
    } catch {}
    syncFloatingPill();
  }

  // =========================================================================
  // 2. Translation Mode Management
  // =========================================================================
  function applyModeClass(mode) {
    state.mode = mode;
    const root = document.documentElement;
    root.classList.remove("nr-mode-en", "nr-mode-bilingual", "nr-mode-zh");
    root.classList.add(`nr-mode-${mode}`);
    syncFloatingPill();
  }

  function getPublicState() {
    return {
      status: state.status,
      mode: state.mode,
      hasTranslations: state.hasTranslations,
      totalBlocks: state.totalBlocks,
      doneBlocks: state.doneBlocks,
      lastError: state.lastError,
    };
  }

  // =========================================================================
  // 3. Smart DOM Article Extractor & Wrapper
  // =========================================================================
  const BLOCK_SELECTOR = "h1, h2, h3, h4, h5, h6, p, li, blockquote, figcaption, dt, dd, td, th";
  const SKIP_ANCESTOR_SELECTOR =
    "pre, code, kbd, samp, script, style, noscript, svg, math, .katex, .MathJax, button, input, textarea, select, [contenteditable='true'], [aria-hidden='true'], #neon-reader-shadow-host";
  const CHROME_SKIP_SELECTOR =
    "nav, header, footer, aside, [role='navigation'], [role='banner'], [role='contentinfo'], [role='complementary'], .sidebar, .toc, .table-of-contents";

  function isElementVisible(el) {
    if (!el || !(el instanceof Element)) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function isAlreadyChinese(text) {
    const cjk = (text.match(/[\u4e00-\u9fff]/g) || []).length;
    const latin = (text.match(/[A-Za-z]/g) || []).length;
    if (latin < 3) return true;
    return cjk > 0 && cjk / (cjk + latin) > 0.35;
  }

  function isMeaningfulEnglish(text) {
    const trimmed = text.replace(/\s+/g, " ").trim();
    if (trimmed.length < 3) return false;
    // Skip pure URLs, numbers, or punctuation
    if (/^(https?:\/\/\S+|[\d\s.,:;/%+\-–—()[\]{}]+)$/i.test(trimmed)) return false;
    const latinWords = trimmed.match(/[A-Za-z]{2,}/g) || [];
    if (latinWords.length === 0) return false;
    return !isAlreadyChinese(trimmed);
  }

  function extractInlineText(nodes) {
    let out = "";
    for (const node of nodes) {
      if (node.nodeType === Node.TEXT_NODE) {
        out += node.nodeValue || "";
      } else if (node.nodeType === Node.ELEMENT_NODE) {
        const el = node;
        if (el.classList?.contains("nr-trans-block")) continue;
        const tag = el.tagName.toLowerCase();
        if (["script", "style", "noscript", "svg", "img", "br"].includes(tag)) {
          if (tag === "br") out += " ";
          continue;
        }
        if (tag === "code" || tag === "kbd" || tag === "samp") {
          const codeText = (el.textContent || "").trim();
          if (codeText) out += ` \`${codeText}\` `;
          continue;
        }
        if (el.matches(".katex, .MathJax, math")) {
          const tex = el.querySelector("annotation[encoding='application/x-tex']")?.textContent?.trim();
          out += tex ? ` $${tex}$ ` : ` ${(el.textContent || "").trim()} `;
          continue;
        }
        out += extractInlineText(el.childNodes);
      }
    }
    return out.replace(/\s+/g, " ").trim();
  }

  function getDirectInlineNodesForBlock(el) {
    const tag = el.tagName.toLowerCase();
    const nodes = [];
    for (const child of Array.from(el.childNodes)) {
      if (child.nodeType === Node.ELEMENT_NODE) {
        if (child.classList.contains("nr-trans-block") || child.classList.contains("nr-orig-content")) {
          continue;
        }
        const cTag = child.tagName.toLowerCase();
        if (tag === "li" && (cTag === "ul" || cTag === "ol" || cTag === "p" || cTag === "div" || cTag === "pre")) {
          break;
        }
        if (cTag === "img" || cTag === "picture" || cTag === "figure" || cTag === "video" || cTag === "iframe") {
          continue;
        }
      }
      nodes.push(child);
    }
    return nodes;
  }

  function findArticleRoot() {
    const candidates = [
      "article",
      "main",
      "[role='main']",
      ".markdown-body",
      ".post-content",
      ".article-content",
      ".entry-content",
      "#main-content",
      ".ltx_document", // arXiv HTML papers
    ];
    for (const sel of candidates) {
      const found = Array.from(document.querySelectorAll(sel)).filter((el) => isElementVisible(el));
      if (found.length > 0) {
        found.sort((a, b) => (b.innerText?.length || 0) - (a.innerText?.length || 0));
        if ((found[0].innerText?.trim().length || 0) > 200) {
          return { root: found[0], isScoped: true };
        }
      }
    }
    return { root: document.body, isScoped: false };
  }

  function collectTranslatableBlocks() {
    const { root, isScoped } = findArticleRoot();
    const rawElements = Array.from(root.querySelectorAll(BLOCK_SELECTOR));
    const blocks = [];

    for (const el of rawElements) {
      if (el.dataset.nrTranslated === "1" || el.dataset.nrPending === "1") continue;
      if (el.closest(SKIP_ANCESTOR_SELECTOR)) continue;
      if (!isScoped && el.closest(CHROME_SKIP_SELECTOR)) continue;
      if (!isElementVisible(el)) continue;

      const tag = el.tagName.toLowerCase();
      // If container has nested translatable blocks (e.g. blockquote > p), let children handle it
      if (tag !== "li") {
        const hasChildBlocks = el.querySelector("p, h1, h2, h3, h4, h5, h6, li, blockquote, pre, table");
        if (hasChildBlocks) continue;
      }

      const inlineNodes = getDirectInlineNodesForBlock(el);
      if (inlineNodes.length === 0) continue;

      const text = extractInlineText(inlineNodes);
      if (!isMeaningfulEnglish(text)) continue;

      blocks.push({ el, inlineNodes, text });
    }

    // Prioritize blocks currently in or near the viewport!
    const vh = window.innerHeight || 800;
    blocks.sort((a, b) => {
      const ra = a.el.getBoundingClientRect();
      const rb = b.el.getBoundingClientRect();
      const score = (r) => {
        if (r.bottom >= 0 && r.top <= vh) return 0; // visible right now
        if (r.top > vh) return 100000 + (r.top - vh); // below viewport
        return 500000 + Math.abs(r.bottom); // above viewport
      };
      return score(ra) - score(rb);
    });

    return blocks;
  }

  function attachTranslationSlot(block) {
    const { el, inlineNodes } = block;
    let transEl = el.querySelector(":scope > .nr-trans-block");
    if (transEl) return transEl;

    // Wrap original inline nodes in a `display: contents` span so `zh` mode hides them cleanly
    let origWrap = el.querySelector(":scope > .nr-orig-content");
    if (!origWrap) {
      origWrap = document.createElement("span");
      origWrap.className = "nr-orig-content";
      const firstNode = inlineNodes[0];
      if (firstNode && firstNode.parentNode === el) {
        el.insertBefore(origWrap, firstNode);
        for (const n of inlineNodes) {
          if (n.parentNode === el) {
            origWrap.appendChild(n);
          }
        }
      }
    }

    transEl = document.createElement("span");
    transEl.className = "nr-trans-block nr-loading";
    transEl.textContent = "AI 翻译中…";

    if (origWrap && origWrap.parentNode === el) {
      origWrap.insertAdjacentElement("afterend", transEl);
    } else {
      el.appendChild(transEl);
    }
    el.dataset.nrPending = "1";
    return transEl;
  }

  // =========================================================================
  // 4. Streaming Batch Translation Engine
  // =========================================================================
  function cancelTranslation() {
    translateRunId++;
    for (const port of activeTranslatePorts) {
      try {
        port.postMessage({ type: "CANCEL" });
        port.disconnect();
      } catch {}
    }
    activeTranslatePorts.clear();

    // Clean up unfinished loading placeholders
    document.querySelectorAll(".nr-trans-block.nr-loading").forEach((node) => {
      const parent = node.parentElement;
      node.remove();
      if (parent) delete parent.dataset.nrPending;
    });

    state.status = state.hasTranslations ? "done" : "idle";
    syncFloatingPill();
  }

  function makeBatches(entries, maxItems = 10, maxChars = 3000) {
    const batches = [];
    let cur = [];
    let chars = 0;
    for (const entry of entries) {
      const len = entry.text.length;
      if (cur.length > 0 && (cur.length >= maxItems || chars + len > maxChars)) {
        batches.push(cur);
        cur = [];
        chars = 0;
      }
      cur.push(entry);
      chars += len;
    }
    if (cur.length > 0) batches.push(cur);
    return batches;
  }

  function runTranslateBatch(batch, runId) {
    return new Promise((resolve) => {
      if (runId !== translateRunId) {
        resolve();
        return;
      }
      const idToEntry = new Map();
      const payloadItems = [];
      for (const entry of batch) {
        idToEntry.set(entry.id, entry);
        payloadItems.push({ id: entry.id, text: entry.text });
      }

      const port = chrome.runtime.connect({ name: "neon-translate-stream" });
      activeTranslatePorts.add(port);

      // Keep MV3 Service Worker alive during long translation batches
      const pingTimer = setInterval(() => {
        try {
          port.postMessage({ type: "PING" });
        } catch {}
      }, 15000);

      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        clearInterval(pingTimer);
        activeTranslatePorts.delete(port);
        // Clean up any items in this batch that didn't receive output
        for (const entry of batch) {
          if (entry.el.dataset.nrTranslated !== "1" && entry.transEl?.classList.contains("nr-loading")) {
            entry.transEl.classList.remove("nr-loading");
            entry.transEl.classList.add("nr-error");
            entry.transEl.textContent = "（该段未能返回译文，可重试）";
            delete entry.el.dataset.nrPending;
          }
        }
        resolve();
      };

      port.onMessage.addListener((msg) => {
        if (runId !== translateRunId) {
          done();
          return;
        }
        if (msg.event === "item" && msg.data) {
          const entry = idToEntry.get(String(msg.data.id));
          if (entry && entry.transEl) {
            entry.transEl.classList.remove("nr-loading", "nr-error");
            entry.transEl.textContent = msg.data.text || "";
            entry.el.dataset.nrTranslated = "1";
            delete entry.el.dataset.nrPending;
            state.hasTranslations = true;
            state.doneBlocks = Math.min(state.totalBlocks, state.doneBlocks + 1);
            syncFloatingPill();
          }
        } else if (msg.event === "error") {
          state.lastError = msg.data?.error || "翻译请求失败";
          for (const entry of batch) {
            if (entry.el.dataset.nrTranslated !== "1" && entry.transEl) {
              entry.transEl.classList.remove("nr-loading");
              entry.transEl.classList.add("nr-error");
              entry.transEl.textContent = `翻译失败：${state.lastError}`;
              delete entry.el.dataset.nrPending;
            }
          }
          syncFloatingPill();
          done();
        } else if (msg.event === "done") {
          done();
        }
      });

      port.onDisconnect.addListener(done);

      port.postMessage({
        type: "START",
        payload: {
          items: payloadItems,
          pageTitle: document.title || "",
          model: state.settings.translateModel || "agy:gemini-4-neon-low",
        },
      });
    });
  }

  async function startPageTranslation(targetMode = "bilingual") {
    if (state.status === "translating") return;
    await loadSettings();
    state.lastError = "";

    const blocks = collectTranslatableBlocks();
    if (blocks.length === 0) {
      if (state.hasTranslations) {
        applyModeClass(targetMode);
        return;
      }
      state.lastError = "未在当前页面检测到需要翻译的英文正文段落。";
      syncFloatingPill();
      showToast(state.lastError);
      return;
    }

    const runId = ++translateRunId;
    state.status = "translating";
    state.totalBlocks = blocks.length;
    state.doneBlocks = 0;
    applyModeClass(targetMode);

    const entries = blocks.map((b, idx) => ({
      id: String(idx),
      el: b.el,
      text: b.text,
      transEl: attachTranslationSlot(b),
    }));

    // Keep first batch small (6 paragraphs) so above-the-fold text appears very quickly!
    const firstBatch = entries.slice(0, 6);
    const restBatches = makeBatches(entries.slice(6), 10, 3200);
    const allBatches = firstBatch.length > 0 ? [firstBatch, ...restBatches] : restBatches;

    const concurrency = 2;
    let cursor = 0;

    async function worker() {
      while (cursor < allBatches.length && runId === translateRunId) {
        const batch = allBatches[cursor++];
        await runTranslateBatch(batch, runId);
      }
    }

    await Promise.all(Array.from({ length: Math.min(concurrency, allBatches.length) }, () => worker()));

    if (runId === translateRunId) {
      state.status = state.lastError && !state.hasTranslations ? "error" : "done";
      syncFloatingPill();
    }
  }

  async function toggleOrTranslate() {
    if (state.status === "translating") {
      return;
    }
    if (!state.hasTranslations) {
      await startPageTranslation("bilingual");
      return;
    }
    // Instant toggle between bilingual <-> original English (0 API calls)
    if (state.mode === "en") {
      applyModeClass("bilingual");
    } else {
      applyModeClass("en");
    }
  }

  async function setDisplayMode(mode) {
    if (!["en", "bilingual", "zh"].includes(mode)) return;
    if (mode === "en") {
      applyModeClass("en");
      return;
    }
    if (!state.hasTranslations && state.status !== "translating") {
      await startPageTranslation(mode);
    } else {
      applyModeClass(mode);
    }
  }

  // =========================================================================
  // 5. Context & Anchor Extraction for Tech & Image Explanation
  // =========================================================================
  let lastSelectionRect = null;
  let lastContextPoint = null;
  let lastContextImageEl = null;

  function cloneRect(r) {
    if (!r || (r.width === 0 && r.height === 0)) return null;
    return {
      left: r.left,
      right: r.right,
      top: r.top,
      bottom: r.bottom,
      width: r.width,
      height: r.height,
    };
  }

  function readCurrentSelectionRect() {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || !sel.toString().trim()) return null;
    const range = sel.getRangeAt(0);
    const rect = cloneRect(range.getBoundingClientRect());
    if (rect) return rect;
    const rects = range.getClientRects();
    if (rects && rects.length > 0) return cloneRect(rects[0]);
    return null;
  }

  document.addEventListener(
    "mouseup",
    () => {
      const r = readCurrentSelectionRect();
      if (r) lastSelectionRect = r;
    },
    true
  );

  document.addEventListener(
    "contextmenu",
    (e) => {
      lastContextPoint = { x: e.clientX, y: e.clientY };
      lastContextImageEl = e.target?.closest?.("img") || null;
      const r = readCurrentSelectionRect();
      if (r) lastSelectionRect = r;
    },
    true
  );

  function cleanBlockText(el) {
    if (!el || !(el instanceof Element)) return "";
    const clone = el.cloneNode(true);
    clone.querySelectorAll?.(".nr-trans-block").forEach((n) => n.remove());
    return (clone.textContent || "").replace(/\s+/g, " ").trim();
  }

  function extractContextAroundElement(el) {
    if (!el || !(el instanceof Element)) return "";
    const container =
      el.closest("figure, p, li, blockquote, td, th, section, article, div") || el.parentElement;
    if (!container) return "";

    const parts = [];
    const seen = new Set();
    const pushUnique = (txt, maxLen) => {
      const t = (txt || "").trim();
      if (!t || seen.has(t)) return;
      seen.add(t);
      parts.push(t.slice(0, maxLen));
    };

    const prevText = cleanBlockText(container.previousElementSibling);
    if (prevText && prevText.length < 450) pushUnique(prevText, 450);

    const selfText = cleanBlockText(container);
    if (selfText) pushUnique(selfText, 700);

    const nextText = cleanBlockText(container.nextElementSibling);
    if (nextText && nextText.length < 450) pushUnique(nextText, 450);

    return parts.join("\n\n").slice(0, 1200);
  }

  function extractCaptionForImage(imgEl) {
    if (!imgEl || !(imgEl instanceof Element)) return "";
    const figure = imgEl.closest("figure");
    if (figure) {
      const cap = figure.querySelector("figcaption");
      const capText = cleanBlockText(cap);
      if (capText) return capText.slice(0, 500);
    }
    const alt = (imgEl.getAttribute("alt") || "").trim();
    const title = (imgEl.getAttribute("title") || "").trim();
    const aria = (imgEl.getAttribute("aria-label") || "").trim();
    return (alt || title || aria).slice(0, 500);
  }

  function waitNextPaint() {
    return new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(resolve));
    });
  }

  function exportImageElToDataUrl(imgEl, maxDim = 1600) {
    try {
      const nw = imgEl.naturalWidth || imgEl.width || 0;
      const nh = imgEl.naturalHeight || imgEl.height || 0;
      if (nw < 8 || nh < 8) return "";
      const scale = Math.min(1, maxDim / Math.max(nw, nh));
      const w = Math.max(1, Math.round(nw * scale));
      const h = Math.max(1, Math.round(nh * scale));
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) return "";
      // White background helps transparent diagrams/formulas stay legible
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(imgEl, 0, 0, w, h);
      return canvas.toDataURL("image/png");
    } catch {
      return "";
    }
  }

  function cropDataUrlByViewportRect(fullDataUrl, rect, maxDim = 1600) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        try {
          const vw = window.innerWidth || document.documentElement.clientWidth || 1;
          const vh = window.innerHeight || document.documentElement.clientHeight || 1;
          const scaleX = img.naturalWidth / vw;
          const scaleY = img.naturalHeight / vh;

          const sx = Math.max(0, Math.round(rect.left * scaleX));
          const sy = Math.max(0, Math.round(rect.top * scaleY));
          const sw = Math.max(1, Math.min(img.naturalWidth - sx, Math.round(rect.width * scaleX)));
          const sh = Math.max(1, Math.min(img.naturalHeight - sy, Math.round(rect.height * scaleY)));

          const outScale = Math.min(1, maxDim / Math.max(sw, sh));
          const dw = Math.max(1, Math.round(sw * outScale));
          const dh = Math.max(1, Math.round(sh * outScale));

          const canvas = document.createElement("canvas");
          canvas.width = dw;
          canvas.height = dh;
          const ctx = canvas.getContext("2d");
          if (!ctx) {
            reject(new Error("Canvas 初始化失败"));
            return;
          }
          ctx.drawImage(img, sx, sy, sw, sh, 0, 0, dw, dh);
          resolve(canvas.toDataURL("image/png"));
        } catch (err) {
          reject(err);
        }
      };
      img.onerror = () => reject(new Error("截图解码失败"));
      img.src = fullDataUrl;
    });
  }

  async function captureViewportCrop(rect) {
    const host = document.getElementById("neon-reader-shadow-host");
    const prevDisplay = host ? host.style.display : "";
    if (host) host.style.display = "none";
    try {
      await waitNextPaint();
      const res = await chrome.runtime.sendMessage({ type: "CAPTURE_VISIBLE_TAB" });
      if (!res?.ok || !res.dataUrl) {
        throw new Error(res?.error || "截取网页画面失败");
      }
      return await cropDataUrlByViewportRect(res.dataUrl, rect);
    } finally {
      if (host) host.style.display = prevDisplay;
    }
  }

  function captureSelectionContext(fallbackTerm = "") {
    const sel = window.getSelection();
    const selectedText = (sel?.toString() || fallbackTerm || "").trim();
    let context = "";
    let anchorRect = readCurrentSelectionRect() || lastSelectionRect;

    if (!anchorRect && lastContextPoint) {
      anchorRect = {
        left: lastContextPoint.x,
        right: lastContextPoint.x + 4,
        top: lastContextPoint.y,
        bottom: lastContextPoint.y + 18,
        width: 4,
        height: 18,
      };
    }

    if (sel && sel.rangeCount > 0) {
      const range = sel.getRangeAt(0);
      let container = range.commonAncestorContainer;
      if (container.nodeType === Node.TEXT_NODE) {
        container = container.parentElement;
      }
      const block = container?.closest?.("p, li, blockquote, td, th, h1, h2, h3, h4, section, article, div");
      if (block) {
        // Clone and remove injected Chinese blocks so context is clean English
        const clone = block.cloneNode(true);
        clone.querySelectorAll?.(".nr-trans-block").forEach((n) => n.remove());
        const mainText = (clone.textContent || "").replace(/\s+/g, " ").trim();
        const prevText = block.previousElementSibling?.innerText?.replace(/\s+/g, " ").trim() || "";
        const nextText = block.nextElementSibling?.innerText?.replace(/\s+/g, " ").trim() || "";

        const parts = [];
        if (prevText && prevText.length < 400) parts.push(prevText);
        if (mainText) parts.push(mainText.slice(0, 900));
        if (nextText && nextText.length < 400) parts.push(nextText);
        context = parts.join("\n\n").slice(0, 1200);
      }
    }

    return {
      term: selectedText || fallbackTerm,
      context,
      anchorRect,
      pageTitle: document.title || "",
      pageUrl: window.location.href,
    };
  }

  // =========================================================================
  // 6. Safe Lightweight Markdown + LaTeX (KaTeX) Renderer
  // =========================================================================
  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function renderLatex(tex, displayMode = false) {
    const cleanTex = String(tex || "").trim();
    if (!cleanTex) return "";
    if (typeof window.katex?.renderToString === "function") {
      try {
        const rendered = window.katex.renderToString(cleanTex, {
          displayMode,
          throwOnError: false,
          strict: "ignore",
          trust: false,
          output: "htmlAndMathml",
        });
        return displayMode ? `<div class="nr-math-block">${rendered}</div>` : rendered;
      } catch {}
    }
    return displayMode
      ? `<div class="nr-math-block"><code class="nr-inline-code">${escapeHtml(cleanTex)}</code></div>`
      : `<code class="nr-inline-code">${escapeHtml(cleanTex)}</code>`;
  }

  function renderInlineMd(raw) {
    const tokens = [];
    const stash = (html) => {
      const idx = tokens.length;
      tokens.push(html);
      return `\u0000TOK${idx}\u0000`;
    };

    // 1. Protect inline code first so `$var` or `\(...\)` inside code is untouched
    let s = String(raw).replace(/`([^`\n]+)`/g, (_m, code) =>
      stash(`<code class="nr-inline-code">${escapeHtml(code)}</code>`)
    );

    // 2. Protect escaped dollar signs `\$`
    s = s.replace(/\\\$/g, () => stash("$"));

    // 3. Display math written inline: $$ ... $$ or \[ ... \]
    s = s.replace(/\$\$([\s\S]+?)\$\$/g, (_m, tex) => stash(renderLatex(tex, true)));
    s = s.replace(/\\\[([\s\S]+?)\\\]/g, (_m, tex) => stash(renderLatex(tex, true)));

    // 4. Inline math: \( ... \)
    s = s.replace(/\\\((.+?)\\\)/g, (_m, tex) => stash(renderLatex(tex, false)));

    // 5. Inline math: $ ... $ (avoid matching currency like "$100 to $200")
    s = s.replace(/(?<!\$)\$(?!\s)([^$\n]+?)(?<!\s)\$(?!\$)/g, (full, tex) => {
      const trimmed = tex.trim();
      // Skip plain currency-like snippets without LaTeX commands/math operators
      if (/^\d[\d,.\s]*(?:k|m|b|万|亿|美元|元)?$/i.test(trimmed)) {
        return full;
      }
      return stash(renderLatex(trimmed, false));
    });

    // 6. Escape remaining plain text and apply Markdown inline formatting
    s = escapeHtml(s);
    s = s.replace(/\*\*\*([^*]+)\*\*\*/g, "<strong><em>$1</em></strong>");
    s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    s = s.replace(/\*([^*\n]+)\*/g, "<em>$1</em>");
    s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');

    // 7. Restore stashed code & math HTML
    s = s.replace(/\u0000TOK(\d+)\u0000/g, (_m, i) => tokens[Number(i)] || "");
    return s;
  }

  function renderMarkdown(md) {
    if (!md) return "";
    const lines = md.replace(/\r\n/g, "\n").split("\n");
    const html = [];
    let inCode = false;
    let codeLang = "";
    let codeLines = [];
    let inMathBlock = false;
    let mathDelim = ""; // "$$" | "\\]"
    let mathLines = [];
    let listType = null; // 'ul' | 'ol'
    let inTable = false;
    let tableRows = [];

    const closeList = () => {
      if (listType) {
        html.push(`</${listType}>`);
        listType = null;
      }
    };

    const flushTable = () => {
      if (!inTable || tableRows.length === 0) return;
      let t = '<div class="nr-table-wrap"><table>';
      tableRows.forEach((row, idx) => {
        if (idx === 1 && row.every((c) => /^:?-+:?$/.test(c.trim()))) return;
        const tag = idx === 0 ? "th" : "td";
        t += `<tr>${row.map((c) => `<${tag}>${renderInlineMd(c.trim())}</${tag}>`).join("")}</tr>`;
      });
      t += "</table></div>";
      html.push(t);
      inTable = false;
      tableRows = [];
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();

      if (trimmed.startsWith("```") && !inMathBlock) {
        closeList();
        flushTable();
        if (!inCode) {
          inCode = true;
          codeLang = trimmed.slice(3).trim();
          codeLines = [];
        } else {
          const langBadge = codeLang ? `<span class="nr-code-lang">${escapeHtml(codeLang)}</span>` : "";
          html.push(
            `<div class="nr-code-wrap"><div class="nr-code-bar">${langBadge}<button class="nr-code-copy" type="button">复制</button></div><pre><code>${escapeHtml(
              codeLines.join("\n")
            )}</code></pre></div>`
          );
          inCode = false;
          codeLang = "";
          codeLines = [];
        }
        continue;
      }

      if (inCode) {
        codeLines.push(line);
        continue;
      }

      // Multi-line display math blocks: $$ ... $$ or \[ ... \]
      if (inMathBlock) {
        if (mathDelim === "$$" && trimmed.endsWith("$$")) {
          const beforeEnd = trimmed.slice(0, -2).trim();
          if (beforeEnd) mathLines.push(beforeEnd);
          html.push(renderLatex(mathLines.join("\n"), true));
          inMathBlock = false;
          mathDelim = "";
          mathLines = [];
        } else if (mathDelim === "\\]" && trimmed.endsWith("\\]")) {
          const beforeEnd = trimmed.slice(0, -2).trim();
          if (beforeEnd) mathLines.push(beforeEnd);
          html.push(renderLatex(mathLines.join("\n"), true));
          inMathBlock = false;
          mathDelim = "";
          mathLines = [];
        } else {
          mathLines.push(line);
        }
        continue;
      }

      // Single-line display math: $$ ... $$ or \[ ... \]
      if (/^\$\$[\s\S]+\$\$$/.test(trimmed) && trimmed.length > 4) {
        closeList();
        flushTable();
        html.push(renderLatex(trimmed.slice(2, -2), true));
        continue;
      }
      if (/^\\\[[\s\S]+\\\]$/.test(trimmed) && trimmed.length > 4) {
        closeList();
        flushTable();
        html.push(renderLatex(trimmed.slice(2, -2), true));
        continue;
      }

      // Start of multi-line display math block
      if (trimmed.startsWith("$$")) {
        closeList();
        flushTable();
        inMathBlock = true;
        mathDelim = "$$";
        mathLines = [];
        const rest = trimmed.slice(2).trim();
        if (rest) mathLines.push(rest);
        continue;
      }
      if (trimmed.startsWith("\\[")) {
        closeList();
        flushTable();
        inMathBlock = true;
        mathDelim = "\\]";
        mathLines = [];
        const rest = trimmed.slice(2).trim();
        if (rest) mathLines.push(rest);
        continue;
      }

      // Table row detection
      if (/^\s*\|.+\|\s*$/.test(line)) {
        closeList();
        const cells = line.trim().slice(1, -1).split("|");
        inTable = true;
        tableRows.push(cells);
        continue;
      } else if (inTable) {
        flushTable();
      }

      if (!trimmed) {
        closeList();
        continue;
      }

      // Headings
      const hMatch = line.match(/^(#{1,4})\s+(.+)$/);
      if (hMatch) {
        closeList();
        const level = Math.min(4, hMatch[1].length);
        html.push(`<h${level}>${renderInlineMd(hMatch[2])}</h${level}>`);
        continue;
      }

      // Horizontal rule
      if (/^([-*_]){3,}\s*$/.test(trimmed)) {
        closeList();
        html.push("<hr />");
        continue;
      }

      // Blockquote
      if (trimmed.startsWith(">")) {
        closeList();
        html.push(`<blockquote>${renderInlineMd(line.replace(/^\s*>\s?/, ""))}</blockquote>`);
        continue;
      }

      // Unordered list
      const ulMatch = line.match(/^\s*[-*+]\s+(.+)$/);
      if (ulMatch) {
        if (listType !== "ul") {
          closeList();
          listType = "ul";
          html.push("<ul>");
        }
        html.push(`<li>${renderInlineMd(ulMatch[1])}</li>`);
        continue;
      }

      // Ordered list
      const olMatch = line.match(/^\s*\d+\.\s+(.+)$/);
      if (olMatch) {
        if (listType !== "ol") {
          closeList();
          listType = "ol";
          html.push("<ol>");
        }
        html.push(`<li>${renderInlineMd(olMatch[1])}</li>`);
        continue;
      }

      closeList();
      html.push(`<p>${renderInlineMd(line)}</p>`);
    }

    closeList();
    flushTable();
    if (inCode && codeLines.length > 0) {
      html.push(`<div class="nr-code-wrap"><pre><code>${escapeHtml(codeLines.join("\n"))}</code></pre></div>`);
    }
    if (inMathBlock && mathLines.length > 0) {
      html.push(renderLatex(mathLines.join("\n"), true));
    }

    return html.join("\n");
  }

  // =========================================================================
  // 7. Shadow DOM UI (Light Theme Floating Pill + Anchored Explanation Card)
  // =========================================================================
  let shadowRoot = null;
  let ui = {};

  const SHADOW_CSS = `
    :host {
      all: initial;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans SC", "Microsoft YaHei", sans-serif;
    }

    * {
      box-sizing: border-box;
    }

    /* Floating Translator Pill (Clean Light Theme) */
    .nr-pill {
      position: fixed;
      right: 20px;
      bottom: 24px;
      z-index: 2147483640;
      display: flex;
      align-items: center;
      gap: 4px;
      padding: 5px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.96);
      border: 1px solid #d5dfee;
      box-shadow: 0 8px 26px rgba(15, 23, 42, 0.14);
      backdrop-filter: blur(12px);
      color: #1e293b;
      font-size: 13px;
      user-select: none;
      transition: transform 0.15s ease, opacity 0.2s ease;
    }

    .nr-pill.hidden {
      display: none !important;
    }

    .nr-pill-btn {
      border: none;
      background: transparent;
      color: #475569;
      padding: 6px 11px;
      border-radius: 999px;
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      transition: background 0.15s ease, color 0.15s ease;
      white-space: nowrap;
    }

    .nr-pill-btn:hover {
      background: #f1f5f9;
      color: #0f172a;
    }

    .nr-pill-btn.primary {
      background: linear-gradient(135deg, #2563eb, #4f46e5);
      color: #ffffff;
      font-weight: 600;
      padding: 6px 14px;
    }

    .nr-pill-btn.primary:hover {
      opacity: 0.94;
      color: #ffffff;
    }

    .nr-pill-btn.active {
      background: #eff6ff;
      color: #1d4ed8;
      box-shadow: inset 0 0 0 1px #bfdbfe;
    }

    .nr-pill-btn.danger {
      color: #dc2626;
    }

    .nr-pill-divider {
      width: 1px;
      height: 16px;
      background: #e2e8f0;
      margin: 0 2px;
    }

    /* Toast (Clean Light Theme) */
    .nr-toast {
      position: fixed;
      right: 20px;
      bottom: 78px;
      z-index: 2147483645;
      max-width: 360px;
      background: #ffffff;
      color: #1e293b;
      border: 1px solid #cbd5e1;
      border-radius: 10px;
      padding: 10px 14px;
      font-size: 13.5px;
      line-height: 1.5;
      box-shadow: 0 10px 28px rgba(15, 23, 42, 0.15);
      opacity: 0;
      transform: translateY(8px);
      pointer-events: none;
      transition: opacity 0.2s ease, transform 0.2s ease;
    }

    .nr-toast.show {
      opacity: 1;
      transform: translateY(0);
    }

    /* Anchored Technical Explanation Card (Light Theme, Positioned Next to Selection) */
    .nr-drawer {
      position: fixed;
      top: 48px;
      left: 48px;
      width: 560px;
      max-width: calc(100vw - 24px);
      max-height: min(740px, calc(100vh - 24px));
      z-index: 2147483644;
      display: flex;
      flex-direction: column;
      background: #ffffff;
      color: #1e293b;
      border: 1px solid #d5dfee;
      border-radius: 14px;
      box-shadow: 0 16px 44px rgba(15, 23, 42, 0.16), 0 3px 12px rgba(15, 23, 42, 0.08);
      transform: scale(0.97) translateY(6px);
      opacity: 0;
      pointer-events: none;
      transition: transform 0.16s cubic-bezier(0.2, 0.8, 0.2, 1), opacity 0.15s ease;
      overflow: hidden;
    }

    .nr-drawer.open {
      transform: scale(1) translateY(0);
      opacity: 1;
      pointer-events: auto;
    }

    .nr-drawer.dragging {
      transition: none;
      user-select: none;
    }

    .nr-resize-handle {
      position: absolute;
      right: 0;
      bottom: 0;
      width: 16px;
      height: 16px;
      cursor: nwse-resize;
      z-index: 6;
    }

    .nr-resize-handle::after {
      content: "";
      position: absolute;
      right: 4px;
      bottom: 4px;
      width: 8px;
      height: 8px;
      border-right: 2px solid #94a3b8;
      border-bottom: 2px solid #94a3b8;
      border-radius: 1px;
    }

    .nr-drawer-header {
      padding: 14px 16px 12px;
      border-bottom: 1px solid #e6ecf5;
      background: #f8fafc;
      display: flex;
      flex-direction: column;
      gap: 9px;
      flex-shrink: 0;
      cursor: grab;
      user-select: none;
    }

    .nr-drawer-header:active {
      cursor: grabbing;
    }

    .nr-header-top {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 10px;
    }

    .nr-title-wrap {
      min-width: 0;
      flex: 1;
    }

    .nr-kicker {
      font-size: 14px;
      color: #475569;
      font-weight: 600;
      display: flex;
      align-items: center;
      gap: 7px;
      margin-bottom: 4px;
    }

    .nr-badge {
      display: inline-block;
      padding: 2px 9px;
      border-radius: 999px;
      font-size: 13px;
      font-weight: 600;
      background: #eff6ff;
      color: #1d4ed8;
      border: 1px solid #bfdbfe;
    }

    .nr-badge.codex {
      background: #ecfdf5;
      color: #047857;
      border-color: #a7f3d0;
    }

    .nr-term-title {
      font-size: 22px;
      font-weight: 700;
      color: #0f172a;
      word-break: break-word;
      line-height: 1.35;
      user-select: text;
      cursor: text;
    }

    .nr-header-actions {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
    }

    .nr-icon-btn {
      border: 1px solid #d5dfee;
      background: #ffffff;
      color: #334155;
      border-radius: 7px;
      padding: 6px 11px;
      font-size: 14px;
      font-weight: 500;
      cursor: pointer;
      transition: all 0.14s ease;
    }

    .nr-icon-btn:hover {
      background: #eff6ff;
      color: #1d4ed8;
      border-color: #93c5fd;
    }

    .nr-controls-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }

    .nr-model-select {
      background: #ffffff;
      color: #1e293b;
      border: 1px solid #cbd5e1;
      border-radius: 7px;
      padding: 6px 10px;
      font-size: 14px;
      outline: none;
      cursor: pointer;
    }

    .nr-model-select:focus {
      border-color: #2563eb;
    }

    .nr-meta-info {
      font-size: 13.5px;
      color: #64748b;
    }

    .nr-history-bar {
      display: flex;
      gap: 6px;
      overflow-x: auto;
      padding-bottom: 2px;
      scrollbar-width: thin;
    }

    .nr-history-bar.hidden {
      display: none;
    }

    .nr-history-chip {
      flex-shrink: 0;
      max-width: 170px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      border: 1px solid #d5dfee;
      background: #ffffff;
      color: #475569;
      border-radius: 999px;
      padding: 5px 12px;
      font-size: 13.5px;
      cursor: pointer;
    }

    .nr-history-chip.active {
      background: #eff6ff;
      border-color: #93c5fd;
      color: #1d4ed8;
      font-weight: 600;
    }

    .nr-context-box {
      padding: 10px 18px;
      background: #f8fafc;
      border-bottom: 1px solid #e6ecf5;
      font-size: 15px;
      color: #475569;
      flex-shrink: 0;
    }

    .nr-context-box.hidden {
      display: none;
    }

    .nr-context-box summary {
      cursor: pointer;
      color: #475569;
      font-weight: 500;
      user-select: none;
    }

    .nr-context-text {
      margin-top: 8px;
      max-height: 120px;
      overflow-y: auto;
      line-height: 1.6;
      color: #334155;
      border-left: 3px solid #93c5fd;
      padding-left: 11px;
    }

    .nr-drawer-body {
      flex: 1;
      overflow-y: auto;
      padding: 18px 20px 22px;
      font-size: 18px;
      line-height: 1.85;
      color: #1e293b;
      background: #ffffff;
      display: flex;
      flex-direction: column;
      gap: 16px;
      user-select: text;
    }

    .nr-msg {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .nr-msg-user {
      align-self: flex-end;
      max-width: 88%;
      background: #eff6ff;
      border: 1px solid #bfdbfe;
      color: #1e3a8a;
      padding: 10px 15px;
      border-radius: 12px 12px 3px 12px;
      font-size: 17px;
      line-height: 1.6;
    }

    .nr-md h1, .nr-md h2, .nr-md h3, .nr-md h4 {
      color: #0f172a;
      margin: 16px 0 8px;
      line-height: 1.4;
      font-weight: 700;
    }
    .nr-md h1:first-child, .nr-md h2:first-child, .nr-md h3:first-child {
      margin-top: 0;
    }
    .nr-md h1 { font-size: 22px; }
    .nr-md h2 { font-size: 20.5px; }
    .nr-md h3 {
      font-size: 19.5px;
      color: #1d4ed8;
    }
    .nr-md h4 { font-size: 18.5px; }
    .nr-md p {
      margin: 9px 0;
    }
    .nr-md ul, .nr-md ol {
      margin: 9px 0 11px 24px;
      padding: 0;
    }
    .nr-md li {
      margin: 6px 0;
    }
    .nr-md strong {
      color: #0f172a;
      font-weight: 700;
    }
    .nr-md blockquote {
      margin: 12px 0;
      padding: 10px 14px;
      border-left: 3.5px solid #3b82f6;
      background: #f0f6ff;
      border-radius: 0 8px 8px 0;
      color: #334155;
    }
    .nr-md hr {
      border: none;
      border-top: 1px solid #e2e8f0;
      margin: 14px 0;
    }
    .nr-md a {
      color: #2563eb;
      text-decoration: underline;
    }
    .nr-inline-code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 16px;
      background: #f1f5f9;
      color: #0f4c81;
      padding: 2px 6px;
      border-radius: 5px;
      border: 1px solid #dce4f0;
    }
    .nr-code-wrap {
      margin: 12px 0;
      border-radius: 9px;
      overflow: hidden;
      border: 1px solid #dce4f0;
      background: #f8fafc;
    }
    .nr-code-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 6px 12px;
      background: #eef2f7;
      border-bottom: 1px solid #dce4f0;
      font-size: 13.5px;
      color: #475569;
    }
    .nr-code-copy {
      background: none;
      border: none;
      color: #2563eb;
      cursor: pointer;
      font-size: 13.5px;
      font-weight: 500;
      padding: 1px 6px;
    }
    .nr-code-wrap pre {
      margin: 0;
      padding: 12px 15px;
      overflow-x: auto;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 15.5px;
      line-height: 1.65;
      color: #1e293b;
    }
    .nr-table-wrap {
      overflow-x: auto;
      margin: 12px 0;
    }
    .nr-md table {
      width: 100%;
      border-collapse: collapse;
      font-size: 16.5px;
    }
    .nr-md th, .nr-md td {
      border: 1px solid #d5dfee;
      padding: 8px 11px;
      text-align: left;
    }
    .nr-md th {
      background: #f1f5f9;
      color: #0f172a;
      font-weight: 600;
    }

    .nr-math-block {
      margin: 12px 0;
      padding: 6px 4px;
      overflow-x: auto;
      overflow-y: hidden;
      text-align: center;
    }

    .nr-md .katex {
      font-size: 1.06em;
    }

    .nr-md .katex-display {
      margin: 0.25em 0;
    }

    .nr-streaming-indicator {
      display: inline-flex;
      align-items: center;
      gap: 9px;
      font-size: 15.5px;
      color: #2563eb;
      padding: 6px 0;
    }

    .nr-dot-pulse {
      width: 10px;
      height: 10px;
      border-radius: 50%;
      background: #2563eb;
      animation: nr-blink 1s ease-in-out infinite;
    }

    @keyframes nr-blink {
      0%, 100% { opacity: 0.25; transform: scale(0.85); }
      50% { opacity: 1; transform: scale(1.1); }
    }

    .nr-err-box {
      background: #fef2f2;
      border: 1px solid #fecaca;
      color: #b91c1c;
      border-radius: 9px;
      padding: 12px 15px;
      font-size: 15.5px;
      line-height: 1.6;
      white-space: pre-wrap;
    }

    .nr-drawer-footer {
      padding: 12px 16px;
      border-top: 1px solid #e6ecf5;
      background: #f8fafc;
      display: flex;
      gap: 10px;
      align-items: flex-end;
      flex-shrink: 0;
    }

    .nr-followup-input {
      flex: 1;
      background: #ffffff;
      color: #1e293b;
      border: 1px solid #cbd5e1;
      border-radius: 9px;
      padding: 10px 13px;
      font-size: 16px;
      font-family: inherit;
      resize: none;
      max-height: 104px;
      outline: none;
      line-height: 1.5;
    }

    .nr-followup-input:focus {
      border-color: #2563eb;
      box-shadow: 0 0 0 2px rgba(37, 99, 235, 0.12);
    }

    .nr-send-btn {
      border: none;
      background: linear-gradient(135deg, #2563eb, #4f46e5);
      color: #ffffff;
      border-radius: 9px;
      padding: 10px 17px;
      font-size: 16px;
      font-weight: 600;
      cursor: pointer;
      white-space: nowrap;
    }

    .nr-send-btn:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }

    /* Image Preview inside Explanation Card */
    .nr-image-preview-wrap {
      padding: 10px 18px;
      background: #f8fafc;
      border-bottom: 1px solid #e6ecf5;
      display: flex;
      align-items: center;
      gap: 12px;
      flex-shrink: 0;
    }

    .nr-image-preview-wrap.hidden {
      display: none;
    }

    .nr-image-thumb {
      max-width: 100%;
      max-height: 170px;
      border-radius: 8px;
      border: 1px solid #d5dfee;
      background: #ffffff;
      object-fit: contain;
      cursor: zoom-in;
      display: block;
      margin: 0 auto;
      box-shadow: 0 2px 8px rgba(15, 23, 42, 0.06);
    }

    /* Lightbox for full-size image viewing */
    .nr-lightbox {
      position: fixed;
      inset: 0;
      z-index: 2147483647;
      background: rgba(15, 23, 42, 0.82);
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 28px;
      cursor: zoom-out;
    }

    .nr-lightbox.hidden {
      display: none;
    }

    .nr-lightbox img {
      max-width: 92vw;
      max-height: 90vh;
      border-radius: 10px;
      background: #ffffff;
      box-shadow: 0 18px 60px rgba(0, 0, 0, 0.45);
    }

    /* Region Capture Overlay */
    .nr-capture-overlay {
      position: fixed;
      inset: 0;
      z-index: 2147483646;
      background: rgba(15, 23, 42, 0.32);
      cursor: crosshair;
      user-select: none;
    }

    .nr-capture-overlay.hidden {
      display: none;
    }

    .nr-capture-hint {
      position: fixed;
      top: 18px;
      left: 50%;
      transform: translateX(-50%);
      background: rgba(15, 23, 42, 0.9);
      color: #f8fafc;
      padding: 9px 18px;
      border-radius: 999px;
      font-size: 14.5px;
      font-weight: 500;
      box-shadow: 0 8px 24px rgba(15, 23, 42, 0.28);
      pointer-events: none;
      white-space: nowrap;
    }

    .nr-capture-box {
      position: fixed;
      border: 2px solid #3b82f6;
      background: rgba(59, 130, 246, 0.14);
      box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.75) inset;
      pointer-events: none;
      display: none;
    }

    .nr-capture-size {
      position: absolute;
      right: 0;
      bottom: -26px;
      background: #1d4ed8;
      color: #ffffff;
      font-size: 12px;
      font-weight: 600;
      padding: 2px 7px;
      border-radius: 5px;
      white-space: nowrap;
    }
  `;

  function positionCardNearAnchor(anchorRect) {
    ensureShadowUI();
    const margin = 12;
    const gap = 14;
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    const defaultW = Math.min(560, vw - margin * 2);
    const preferredH = Math.min(720, vh - margin * 2);

    ui.drawer.style.height = "";
    ui.drawer.style.width = `${defaultW}px`;

    if (!anchorRect) {
      ui.drawer.style.left = `${Math.max(margin, vw - defaultW - 24)}px`;
      ui.drawer.style.top = `${Math.max(margin, 40)}px`;
      ui.drawer.style.maxHeight = `${preferredH}px`;
      return;
    }

    const spaceRight = vw - anchorRect.right - gap - margin;
    const spaceLeft = anchorRect.left - gap - margin;
    const spaceBelow = vh - anchorRect.bottom - gap - margin;
    const spaceAbove = anchorRect.top - gap - margin;

    let left;
    let top;
    let width = defaultW;
    let maxHeight = preferredH;

    if (spaceRight >= 360) {
      // Place directly to the right of the queried term
      width = Math.min(defaultW, spaceRight);
      left = anchorRect.right + gap;
      top = Math.max(margin, Math.min(anchorRect.top - 24, vh - Math.min(preferredH, 520) - margin));
      maxHeight = Math.min(680, vh - top - margin);
    } else if (spaceLeft >= 360) {
      // Place directly to the left of the queried term
      width = Math.min(defaultW, spaceLeft);
      left = anchorRect.left - gap - width;
      top = Math.max(margin, Math.min(anchorRect.top - 24, vh - Math.min(preferredH, 520) - margin));
      maxHeight = Math.min(680, vh - top - margin);
    } else if (spaceBelow >= 260 || spaceBelow >= spaceAbove) {
      // Place right below the queried term
      left = Math.max(margin, Math.min(anchorRect.left, vw - width - margin));
      top = Math.min(vh - 220, anchorRect.bottom + gap);
      maxHeight = Math.max(220, vh - top - margin);
    } else {
      // Place right above the queried term
      left = Math.max(margin, Math.min(anchorRect.left, vw - width - margin));
      maxHeight = Math.max(220, Math.min(preferredH, spaceAbove));
      top = Math.max(margin, anchorRect.top - gap - maxHeight);
    }

    ui.drawer.style.width = `${Math.round(width)}px`;
    ui.drawer.style.left = `${Math.round(Math.max(margin, Math.min(left, vw - width - margin)))}px`;
    ui.drawer.style.top = `${Math.round(Math.max(margin, top))}px`;
    ui.drawer.style.maxHeight = `${Math.round(maxHeight)}px`;
  }

  function ensureKatexFontsInDocument() {
    if (document.getElementById("ai-reader-katex-fonts")) return;
    try {
      const link = document.createElement("link");
      link.id = "ai-reader-katex-fonts";
      link.rel = "stylesheet";
      link.href = chrome.runtime.getURL("vendor/katex/katex-fonts.css");
      (document.head || document.documentElement).appendChild(link);
    } catch {}
  }

  function ensureShadowUI() {
    if (shadowRoot) return;
    // Remove any stale shadow host left over from a previous extension reload
    document.querySelectorAll("#neon-reader-shadow-host").forEach((el) => el.remove());
    ensureKatexFontsInDocument();
    const host = document.createElement("div");
    host.id = "neon-reader-shadow-host";
    document.documentElement.appendChild(host);
    shadowRoot = host.attachShadow({ mode: "open" });

    let katexCssLink = "";
    try {
      katexCssLink = `<link rel="stylesheet" href="${chrome.runtime.getURL("vendor/katex/katex.min.css")}" />`;
    } catch {}

    shadowRoot.innerHTML = `
      ${katexCssLink}
      <style>${SHADOW_CSS}</style>
      <div id="nrPill" class="nr-pill hidden"></div>
      <div id="nrToast" class="nr-toast"></div>
      <div id="nrCaptureOverlay" class="nr-capture-overlay hidden">
        <div class="nr-capture-hint">拖拽框选要让 AI Reader 讲解的图片 / 图表区域（按 Esc 或右键取消）</div>
        <div id="nrCaptureBox" class="nr-capture-box"><span id="nrCaptureSize" class="nr-capture-size"></span></div>
      </div>
      <div id="nrLightbox" class="nr-lightbox hidden" title="点击任意位置关闭放大预览">
        <img id="nrLightboxImg" alt="放大预览" />
      </div>
      <aside id="nrDrawer" class="nr-drawer" aria-label="AI Reader 技术要点讲解">
        <div id="nrResizeHandle" class="nr-resize-handle" title="拖拽调整大小"></div>
        <div id="nrDrawerHeader" class="nr-drawer-header" title="按住标题栏可拖动位置">
          <div class="nr-header-top">
            <div class="nr-title-wrap">
              <div class="nr-kicker">
                <span id="nrKickerText">技术要点讲解</span>
                <span id="nrBackendBadge" class="nr-badge">Antigravity</span>
              </div>
              <div id="nrTermTitle" class="nr-term-title"></div>
            </div>
            <div class="nr-header-actions">
              <button id="nrCopyBtn" class="nr-icon-btn" type="button" title="复制 Markdown">复制</button>
              <button id="nrRetryBtn" class="nr-icon-btn" type="button" title="重新讲解">重讲</button>
              <button id="nrCloseBtn" class="nr-icon-btn" type="button" title="关闭 (Esc)">✕</button>
            </div>
          </div>
          <div class="nr-controls-row">
            <select id="nrModelSelect" class="nr-model-select" title="自由切换后端与模型"></select>
            <span id="nrMetaInfo" class="nr-meta-info"></span>
          </div>
          <div id="nrHistoryBar" class="nr-history-bar hidden"></div>
        </div>
        <div id="nrImagePreviewWrap" class="nr-image-preview-wrap hidden">
          <img id="nrImageThumb" class="nr-image-thumb" alt="待讲解图片预览" title="点击放大查看原图" />
        </div>
        <details id="nrContextBox" class="nr-context-box hidden">
          <summary>查看已捕获的上下文片段</summary>
          <div id="nrContextText" class="nr-context-text"></div>
        </details>
        <div id="nrDrawerBody" class="nr-drawer-body"></div>
        <div class="nr-drawer-footer">
          <textarea id="nrFollowupInput" class="nr-followup-input" rows="1" placeholder="继续追问这个概念（Enter 发送，Shift+Enter 换行）…"></textarea>
          <button id="nrSendBtn" class="nr-send-btn" type="button">追问</button>
        </div>
      </aside>
    `;

    ui = {
      pill: shadowRoot.getElementById("nrPill"),
      toast: shadowRoot.getElementById("nrToast"),
      captureOverlay: shadowRoot.getElementById("nrCaptureOverlay"),
      captureBox: shadowRoot.getElementById("nrCaptureBox"),
      captureSize: shadowRoot.getElementById("nrCaptureSize"),
      lightbox: shadowRoot.getElementById("nrLightbox"),
      lightboxImg: shadowRoot.getElementById("nrLightboxImg"),
      drawer: shadowRoot.getElementById("nrDrawer"),
      drawerHeader: shadowRoot.getElementById("nrDrawerHeader"),
      resizeHandle: shadowRoot.getElementById("nrResizeHandle"),
      kickerText: shadowRoot.getElementById("nrKickerText"),
      backendBadge: shadowRoot.getElementById("nrBackendBadge"),
      termTitle: shadowRoot.getElementById("nrTermTitle"),
      copyBtn: shadowRoot.getElementById("nrCopyBtn"),
      retryBtn: shadowRoot.getElementById("nrRetryBtn"),
      closeBtn: shadowRoot.getElementById("nrCloseBtn"),
      modelSelect: shadowRoot.getElementById("nrModelSelect"),
      metaInfo: shadowRoot.getElementById("nrMetaInfo"),
      historyBar: shadowRoot.getElementById("nrHistoryBar"),
      imagePreviewWrap: shadowRoot.getElementById("nrImagePreviewWrap"),
      imageThumb: shadowRoot.getElementById("nrImageThumb"),
      contextBox: shadowRoot.getElementById("nrContextBox"),
      contextText: shadowRoot.getElementById("nrContextText"),
      drawerBody: shadowRoot.getElementById("nrDrawerBody"),
      followupInput: shadowRoot.getElementById("nrFollowupInput"),
      sendBtn: shadowRoot.getElementById("nrSendBtn"),
    };

    // Image lightbox zoom
    ui.imageThumb.addEventListener("click", () => {
      const src = ui.imageThumb.src;
      if (!src) return;
      ui.lightboxImg.src = src;
      ui.lightbox.classList.remove("hidden");
    });
    ui.lightbox.addEventListener("click", () => {
      ui.lightbox.classList.add("hidden");
      ui.lightboxImg.src = "";
    });

    // Close button & Escape key
    ui.closeBtn.addEventListener("click", closeDrawer);
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        if (ui.lightbox && !ui.lightbox.classList.contains("hidden")) {
          ui.lightbox.classList.add("hidden");
          ui.lightboxImg.src = "";
          return;
        }
        if (captureState.active) {
          cancelRegionCapture();
          return;
        }
        if (explainState.open) {
          closeDrawer();
        }
      }
    });

    // Copy entire explanation markdown
    ui.copyBtn.addEventListener("click", async () => {
      const session = explainState.sessions[explainState.activeIndex];
      if (!session) return;
      const md = session.messages
        .filter((m) => m.role === "assistant")
        .map((m) => m.content)
        .join("\n\n---\n\n");
      try {
        await navigator.clipboard.writeText(md);
        showToast("已复制讲解内容 (Markdown)");
      } catch {
        showToast("复制失败，请手动选中复制");
      }
    });

    // Delegate code block copy buttons
    ui.drawerBody.addEventListener("click", async (e) => {
      const btn = e.target?.closest?.(".nr-code-copy");
      if (!btn) return;
      const code = btn.closest(".nr-code-wrap")?.querySelector("code")?.textContent || "";
      try {
        await navigator.clipboard.writeText(code);
        btn.textContent = "已复制";
        setTimeout(() => {
          btn.textContent = "复制";
        }, 1200);
      } catch {}
    });

    // Retry / regenerate with current selected model
    ui.retryBtn.addEventListener("click", () => {
      const session = explainState.sessions[explainState.activeIndex];
      if (!session) return;
      session.model = ui.modelSelect.value;
      session.messages = [];
      session.error = "";
      streamExplainForSession(session, "");
    });

    ui.modelSelect.addEventListener("change", () => {
      const session = explainState.sessions[explainState.activeIndex];
      if (!session) return;
      session.model = ui.modelSelect.value;
      updateBackendBadge(session.model);
      if (session.messages.length <= 1) {
        session.messages = [];
        session.error = "";
        streamExplainForSession(session, "");
      }
    });

    // Follow-up submit
    const submitFollowup = () => {
      const q = ui.followupInput.value.trim();
      const session = explainState.sessions[explainState.activeIndex];
      if (!q || !session || explainState.streaming) return;
      ui.followupInput.value = "";
      ui.followupInput.style.height = "auto";
      streamExplainForSession(session, q);
    };

    ui.sendBtn.addEventListener("click", submitFollowup);
    ui.followupInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        submitFollowup();
      }
    });
    ui.followupInput.addEventListener("input", () => {
      ui.followupInput.style.height = "auto";
      ui.followupInput.style.height = `${Math.min(96, ui.followupInput.scrollHeight)}px`;
    });

    // Drag card by header
    ui.drawerHeader.addEventListener("mousedown", (e) => {
      if (e.target.closest("button, select, input, .nr-term-title")) return;
      e.preventDefault();
      const rect = ui.drawer.getBoundingClientRect();
      const offsetX = e.clientX - rect.left;
      const offsetY = e.clientY - rect.top;
      ui.drawer.classList.add("dragging");

      const onMove = (ev) => {
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const nextL = Math.max(8, Math.min(vw - rect.width - 8, ev.clientX - offsetX));
        const nextT = Math.max(8, Math.min(vh - 60, ev.clientY - offsetY));
        ui.drawer.style.left = `${Math.round(nextL)}px`;
        ui.drawer.style.top = `${Math.round(nextT)}px`;
      };
      const onUp = () => {
        ui.drawer.classList.remove("dragging");
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    });

    // Resize card from bottom-right corner
    ui.resizeHandle.addEventListener("mousedown", (e) => {
      e.preventDefault();
      const startX = e.clientX;
      const startY = e.clientY;
      const rect = ui.drawer.getBoundingClientRect();
      ui.drawer.classList.add("dragging");

      const onMove = (ev) => {
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const nextW = Math.max(360, Math.min(vw - rect.left - 12, rect.width + (ev.clientX - startX)));
        const nextH = Math.max(260, Math.min(vh - rect.top - 12, rect.height + (ev.clientY - startY)));
        ui.drawer.style.width = `${Math.round(nextW)}px`;
        ui.drawer.style.height = `${Math.round(nextH)}px`;
        ui.drawer.style.maxHeight = `${Math.round(nextH)}px`;
      };
      const onUp = () => {
        ui.drawer.classList.remove("dragging");
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    });
  }

  let toastTimer = null;
  function showToast(msg) {
    ensureShadowUI();
    ui.toast.textContent = msg;
    ui.toast.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      ui.toast.classList.remove("show");
    }, 2800);
  }

  function syncFloatingPill() {
    ensureShadowUI();
    const shouldShow =
      state.settings.showFloatingBtn || state.status === "translating" || state.hasTranslations;
    ui.pill.classList.toggle("hidden", !shouldShow);
    if (!shouldShow) return;

    if (state.status === "translating") {
      ui.pill.innerHTML = `
        <span style="padding:0 9px;color:#2563eb;font-weight:600;">译 ${state.doneBlocks}/${state.totalBlocks}</span>
        <button class="nr-pill-btn danger" data-act="cancel" type="button">停止</button>
      `;
    } else if (!state.hasTranslations) {
      ui.pill.innerHTML = `
        <button class="nr-pill-btn primary" data-act="translate" type="button" title="点击使用 AI Reader 翻译页面 (Alt+T)">译 翻译</button>
        ${explainState.sessions.length > 0 ? '<button class="nr-pill-btn" data-act="drawer" type="button" title="打开 AI 讲解卡片">讲解</button>' : ""}
      `;
    } else {
      ui.pill.innerHTML = `
        <button class="nr-pill-btn ${state.mode === "en" ? "active" : ""}" data-act="mode-en" type="button">原文</button>
        <button class="nr-pill-btn ${state.mode === "bilingual" ? "active" : ""}" data-act="mode-bilingual" type="button">双语</button>
        <button class="nr-pill-btn ${state.mode === "zh" ? "active" : ""}" data-act="mode-zh" type="button">译文</button>
        <span class="nr-pill-divider"></span>
        <button class="nr-pill-btn" data-act="more" type="button" title="翻译新出现的段落">↻</button>
        ${explainState.sessions.length > 0 ? '<button class="nr-pill-btn" data-act="drawer" type="button" title="打开 AI 讲解卡片">讲解</button>' : ""}
      `;
    }

    ui.pill.querySelectorAll("button").forEach((btn) => {
      btn.addEventListener("click", () => {
        const act = btn.dataset.act;
        if (act === "translate") startPageTranslation("bilingual");
        else if (act === "cancel") cancelTranslation();
        else if (act === "mode-en") setDisplayMode("en");
        else if (act === "mode-bilingual") setDisplayMode("bilingual");
        else if (act === "mode-zh") setDisplayMode("zh");
        else if (act === "more") startPageTranslation(state.mode === "en" ? "bilingual" : state.mode);
        else if (act === "drawer") openDrawer();
      });
    });
  }

  // =========================================================================
  // 8. Tech Explanation Streaming Logic
  // =========================================================================
  function openDrawer(anchorRect) {
    ensureShadowUI();
    if (anchorRect !== undefined) {
      positionCardNearAnchor(anchorRect);
    } else if (!ui.drawer.dataset.nrPositioned) {
      const cur = explainState.sessions[explainState.activeIndex];
      positionCardNearAnchor(cur?.anchorRect || null);
    }
    ui.drawer.dataset.nrPositioned = "1";
    explainState.open = true;
    ui.drawer.classList.add("open");
    renderActiveExplainSession();
  }

  function closeDrawer() {
    explainState.open = false;
    if (ui.drawer) ui.drawer.classList.remove("open");
    stopExplainStream();
  }

  function stopExplainStream() {
    if (explainState.pingTimer) {
      clearInterval(explainState.pingTimer);
      explainState.pingTimer = null;
    }
    if (explainState.port) {
      try {
        explainState.port.postMessage({ type: "CANCEL" });
        explainState.port.disconnect();
      } catch {}
      explainState.port = null;
    }
    explainState.streaming = false;
    explainState.waitingElapsed = 0;
    explainState.receivedFirstDelta = false;
  }

  function renderHistoryBar() {
    if (explainState.sessions.length <= 1) {
      ui.historyBar.classList.add("hidden");
      return;
    }
    ui.historyBar.classList.remove("hidden");
    ui.historyBar.innerHTML = "";
    explainState.sessions.forEach((sess, idx) => {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = `nr-history-chip ${idx === explainState.activeIndex ? "active" : ""}`;
      chip.textContent = sess.kind === "image" ? `🖼️ ${sess.term}` : sess.term;
      chip.title = sess.term;
      chip.addEventListener("click", () => {
        stopExplainStream();
        explainState.activeIndex = idx;
        renderActiveExplainSession();
      });
      ui.historyBar.appendChild(chip);
    });
  }

  function getActiveModelCatalog() {
    if (state.settings.modelCatalog?.groups?.length) {
      return state.settings.modelCatalog;
    }
    return FALLBACK_MODEL_CATALOG;
  }

  function normalizeModelId(val) {
    const catalog = getActiveModelCatalog();
    const raw = String(val || "").trim();
    const allIds = [];
    for (const g of catalog.groups || []) {
      for (const m of g.models || []) allIds.push(m.id);
    }
    if (!raw) return allIds[0] || "agy:gemini-4-neon-medium";
    if (allIds.includes(raw)) return raw;
    if (allIds.includes(`agy:${raw}`)) return `agy:${raw}`;
    const legacyGpt = /^gpt-(low|medium|high|xhigh)$/.exec(raw);
    if (legacyGpt) {
      const match = allIds.find((id) => id.startsWith("codex:") && id.endsWith(`@${legacyGpt[1]}`));
      if (match) return match;
    }
    return raw;
  }

  function isCodexModelId(model) {
    const s = String(model || "").trim();
    return s.startsWith("codex:") || s.startsWith("gpt-");
  }

  function getModelDisplayLabel(model) {
    const norm = normalizeModelId(model);
    const catalog = getActiveModelCatalog();
    for (const g of catalog.groups || []) {
      for (const m of g.models || []) {
        if (m.id === norm) return m.label || m.id;
      }
    }
    return norm.replace(/^(agy|codex):/, "");
  }

  function getModelBrand(model) {
    return isCodexModelId(model) ? "Codex · GPT" : "Antigravity · agy";
  }

  function updateBackendBadge(model) {
    if (!ui.backendBadge) return;
    const codex = isCodexModelId(model);
    ui.backendBadge.textContent = getModelBrand(model);
    ui.backendBadge.classList.toggle("codex", codex);
  }

  let renderedCatalogSig = "";
  function syncCardModelSelect(selectedModel) {
    if (!ui.modelSelect) return;
    const catalog = getActiveModelCatalog();
    const norm = normalizeModelId(selectedModel);
    const sig = JSON.stringify(catalog);

    if (sig !== renderedCatalogSig) {
      ui.modelSelect.innerHTML = "";
      for (const group of catalog.groups || []) {
        if (!group.models || group.models.length === 0) continue;
        const og = document.createElement("optgroup");
        og.label = group.label || group.backend;
        for (const m of group.models) {
          const opt = document.createElement("option");
          opt.value = m.id;
          opt.textContent = m.label || m.id;
          og.appendChild(opt);
        }
        ui.modelSelect.appendChild(og);
      }
      renderedCatalogSig = sig;
    }

    const exists = Array.from(ui.modelSelect.options).some((o) => o.value === norm);
    if (!exists && norm) {
      const opt = document.createElement("option");
      opt.value = norm;
      opt.textContent = norm.replace(/^(agy|codex):/, "");
      ui.modelSelect.insertBefore(opt, ui.modelSelect.firstChild);
    }
    ui.modelSelect.value = norm;
  }

  async function ensureModelCatalogLoaded() {
    if (state.settings.modelCatalog?.groups?.length) return;
    try {
      const res = await chrome.runtime.sendMessage({ type: "FETCH_MODELS", refresh: false });
      if (res?.ok && res.catalog?.groups?.length) {
        state.settings.modelCatalog = res.catalog;
        const cur = explainState.sessions[explainState.activeIndex];
        if (cur && ui.modelSelect) {
          cur.model = normalizeModelId(cur.model);
          syncCardModelSelect(cur.model);
          updateBackendBadge(cur.model);
        }
      }
    } catch {}
  }

  function updateStreamingStatusText() {
    if (!ui.metaInfo) return;
    const session = explainState.sessions[explainState.activeIndex];
    const shortLabel = getModelDisplayLabel(session?.model).split(" (")[0];
    const elapsedSec = Math.round(explainState.waitingElapsed || 0);
    if (explainState.streaming) {
      ui.metaInfo.textContent = explainState.receivedFirstDelta
        ? `${shortLabel} 正在输出…`
        : elapsedSec >= 3
        ? `${shortLabel} 深度思考中… (${elapsedSec}s)`
        : `${shortLabel} 思考与生成中…`;
      const indicatorSpan = ui.drawerBody?.querySelector(".nr-streaming-label");
      if (indicatorSpan) {
        indicatorSpan.textContent = explainState.receivedFirstDelta
          ? "正在流式输出…"
          : elapsedSec >= 3
          ? `深度思考中，请稍候… (${elapsedSec}s)`
          : "正在连接与思考…";
      }
    }
  }

  function renderActiveExplainSession(forceScroll = false) {
    ensureShadowUI();
    const session = explainState.sessions[explainState.activeIndex];
    if (!session) return;

    const prevScrollHeight = ui.drawerBody.scrollHeight;
    const prevScrollTop = ui.drawerBody.scrollTop;
    const wasNearBottom = prevScrollHeight - prevScrollTop - ui.drawerBody.clientHeight < 90;

    const isImage = session.kind === "image";
    ui.kickerText.textContent = isImage ? "图表 / 图片讲解" : "技术要点讲解";
    session.model = normalizeModelId(session.model);
    updateBackendBadge(session.model);
    syncCardModelSelect(session.model);
    ui.followupInput.placeholder = isImage
      ? "继续追问这张图的细节（Enter 发送，Shift+Enter 换行）…"
      : "继续追问这个概念（Enter 发送，Shift+Enter 换行）…";
    ui.termTitle.textContent = session.term;
    if (explainState.streaming) {
      updateStreamingStatusText();
    } else {
      ui.metaInfo.textContent = session.duration ? `耗时 ${session.duration}s` : "";
    }

    const previewSrc = session.previewUrl || session.imageDataUrl || session.fallbackImageDataUrl || session.imageUrl || "";
    if (isImage && previewSrc) {
      ui.imagePreviewWrap.classList.remove("hidden");
      if (ui.imageThumb.src !== previewSrc) {
        ui.imageThumb.src = previewSrc;
      }
    } else {
      ui.imagePreviewWrap.classList.add("hidden");
    }

    if (session.context) {
      ui.contextBox.classList.remove("hidden");
      ui.contextText.textContent = session.context;
    } else {
      ui.contextBox.classList.add("hidden");
    }

    renderHistoryBar();

    const parts = [];
    session.messages.forEach((m) => {
      if (m.role === "user") {
        parts.push(`<div class="nr-msg"><div class="nr-msg-user">${escapeHtml(m.content)}</div></div>`);
      } else if (m.content) {
        parts.push(`<div class="nr-msg nr-md">${renderMarkdown(m.content)}</div>`);
      }
    });

    if (explainState.streaming) {
      const elapsedSec = Math.round(explainState.waitingElapsed || 0);
      const label = explainState.receivedFirstDelta
        ? "正在流式输出…"
        : elapsedSec >= 3
        ? `深度思考中，请稍候… (${elapsedSec}s)`
        : "正在连接与思考…";
      parts.push(
        `<div class="nr-streaming-indicator"><span class="nr-dot-pulse"></span><span class="nr-streaming-label">${label}</span></div>`
      );
    }

    if (session.error) {
      parts.push(`<div class="nr-err-box">${escapeHtml(session.error)}</div>`);
    }

    ui.drawerBody.innerHTML = parts.join("\n");
    if (forceScroll || wasNearBottom) {
      ui.drawerBody.scrollTop = ui.drawerBody.scrollHeight;
    } else {
      ui.drawerBody.scrollTop = prevScrollTop;
    }
    ui.sendBtn.disabled = explainState.streaming;
  }

  function streamExplainForSession(session, followUpQuestion = "") {
    stopExplainStream();
    explainState.streaming = true;
    explainState.waitingElapsed = 0;
    explainState.receivedFirstDelta = false;
    session.error = "";

    // Filter out any empty placeholder messages from previous failed turns
    const historyForApi = session.messages
      .filter((m) => (m.content || "").trim().length > 0)
      .map((m) => ({ role: m.role, content: m.content }));
    if (followUpQuestion) {
      session.messages.push({ role: "user", content: followUpQuestion });
    }

    const assistantMsg = { role: "assistant", content: "" };
    session.messages.push(assistantMsg);
    renderActiveExplainSession(true);

    const isImage = session.kind === "image";
    const port = chrome.runtime.connect({
      name: isImage ? "neon-explain-image-stream" : "neon-explain-stream",
    });
    explainState.port = port;
    let finished = false;

    const clearPing = () => {
      if (explainState.pingTimer) {
        clearInterval(explainState.pingTimer);
        explainState.pingTimer = null;
      }
    };

    // Bidirectional keep-alive every 15s so Chrome MV3 Service Worker never hits 30s idle timeout
    explainState.pingTimer = setInterval(() => {
      if (explainState.port !== port || finished) {
        clearPing();
        return;
      }
      try {
        port.postMessage({ type: "PING" });
      } catch {
        clearPing();
      }
    }, 15000);

    port.onMessage.addListener((msg) => {
      if (explainState.port !== port) return;
      if (msg.event === "meta") {
        if (isImage && msg.data?.imageId) {
          session.imageId = msg.data.imageId;
        }
      } else if (msg.event === "ping") {
        explainState.waitingElapsed = Number(msg.data?.elapsed || 0);
        updateStreamingStatusText();
      } else if (msg.event === "delta" && msg.data?.text) {
        explainState.receivedFirstDelta = true;
        assistantMsg.content += msg.data.text;
        renderActiveExplainSession();
      } else if (msg.event === "done") {
        finished = true;
        clearPing();
        if (isImage && msg.data?.imageId) {
          session.imageId = msg.data.imageId;
        }
        if (!assistantMsg.content && msg.data?.fullText) {
          assistantMsg.content = msg.data.fullText;
        }
        if (!assistantMsg.content.trim()) {
          const idx = session.messages.indexOf(assistantMsg);
          if (idx !== -1) session.messages.splice(idx, 1);
          session.error = "模型未返回有效文本内容，请点击右上角「重讲」或重新追问。";
        }
        session.duration = msg.data?.duration || "";
        explainState.streaming = false;
        explainState.port = null;
        renderActiveExplainSession();
      } else if (msg.event === "error") {
        finished = true;
        clearPing();
        session.error = msg.data?.error || (isImage ? "图片讲解失败" : "技术要点讲解失败");
        if (!assistantMsg.content.trim()) {
          const idx = session.messages.indexOf(assistantMsg);
          if (idx !== -1) session.messages.splice(idx, 1);
        }
        explainState.streaming = false;
        explainState.port = null;
        renderActiveExplainSession(true);
      }
    });

    port.onDisconnect.addListener(() => {
      if (explainState.port === port) {
        clearPing();
        explainState.streaming = false;
        explainState.port = null;
        if (!finished) {
          if (!assistantMsg.content.trim()) {
            const idx = session.messages.indexOf(assistantMsg);
            if (idx !== -1) session.messages.splice(idx, 1);
            session.error = "连接意外中断，未收到回复，请点击右上角「重讲」或重新发送追问。";
          } else {
            session.error = "流式连接意外中断，以上回复可能不完整。";
          }
        }
        renderActiveExplainSession(true);
      }
    });

    const payload = isImage
      ? {
          imageId: session.imageId || "",
          imageDataUrl: session.imageId ? "" : session.imageDataUrl || "",
          imageUrl: session.imageId ? "" : session.imageUrl || "",
          fallbackImageDataUrl: session.imageId ? "" : session.fallbackImageDataUrl || "",
          title: session.term,
          caption: session.caption || "",
          context: session.context,
          pageTitle: session.pageTitle,
          pageUrl: session.pageUrl,
          model: session.model,
          history: historyForApi,
          question: followUpQuestion,
        }
      : {
          term: session.term,
          context: session.context,
          pageTitle: session.pageTitle,
          pageUrl: session.pageUrl,
          model: session.model,
          history: historyForApi,
          question: followUpQuestion,
        };

    port.postMessage({
      type: "START",
      payload,
    });
  }

  async function triggerExplainSelection(fallbackTerm) {
    await loadSettings();
    const captured = captureSelectionContext(fallbackTerm);
    if (!captured.term) {
      showToast("请先选中一个技术名词或短语。");
      return;
    }

    const session = {
      kind: "text",
      term: captured.term.slice(0, 180),
      context: captured.context,
      anchorRect: captured.anchorRect,
      pageTitle: captured.pageTitle,
      pageUrl: captured.pageUrl,
      model: normalizeModelId(state.settings.explainModel || "agy:gemini-4-neon-medium"),
      messages: [],
      duration: "",
      error: "",
    };

    explainState.sessions.unshift(session);
    if (explainState.sessions.length > 10) explainState.sessions.pop();
    explainState.activeIndex = 0;

    openDrawer(captured.anchorRect);
    ensureModelCatalogLoaded();
    syncFloatingPill();
    streamExplainForSession(session, "");
  }

  function findTargetImageElement(srcUrl) {
    if (lastContextImageEl && lastContextImageEl.isConnected) {
      const curSrc = lastContextImageEl.currentSrc || lastContextImageEl.src || "";
      if (!srcUrl || curSrc === srcUrl || lastContextImageEl.src === srcUrl) {
        return lastContextImageEl;
      }
    }
    if (srcUrl) {
      const imgs = Array.from(document.querySelectorAll("img"));
      const matches = imgs.filter((img) => img.currentSrc === srcUrl || img.src === srcUrl);
      if (matches.length === 1) return matches[0];
      if (matches.length > 1 && lastContextPoint) {
        matches.sort((a, b) => {
          const ra = a.getBoundingClientRect();
          const rb = b.getBoundingClientRect();
          const da = Math.hypot(ra.left + ra.width / 2 - lastContextPoint.x, ra.top + ra.height / 2 - lastContextPoint.y);
          const db = Math.hypot(rb.left + rb.width / 2 - lastContextPoint.x, rb.top + rb.height / 2 - lastContextPoint.y);
          return da - db;
        });
        return matches[0];
      }
    }
    return lastContextImageEl && lastContextImageEl.isConnected ? lastContextImageEl : null;
  }

  async function startImageExplainSession({
    title,
    caption = "",
    context = "",
    anchorRect = null,
    imageDataUrl = "",
    imageUrl = "",
    fallbackImageDataUrl = "",
    previewUrl = "",
  }) {
    await loadSettings();
    const cleanTitle = (title || caption || "网页图片解析").trim().slice(0, 120);
    const session = {
      kind: "image",
      term: cleanTitle,
      caption,
      context,
      anchorRect,
      pageTitle: document.title || "",
      pageUrl: window.location.href,
      imageId: "",
      imageDataUrl,
      imageUrl,
      fallbackImageDataUrl,
      previewUrl: previewUrl || imageDataUrl || fallbackImageDataUrl || imageUrl,
      model: normalizeModelId(state.settings.explainModel || "agy:gemini-4-neon-medium"),
      messages: [],
      duration: "",
      error: "",
    };

    explainState.sessions.unshift(session);
    if (explainState.sessions.length > 10) explainState.sessions.pop();
    explainState.activeIndex = 0;

    openDrawer(anchorRect);
    ensureModelCatalogLoaded();
    syncFloatingPill();
    streamExplainForSession(session, "");
  }

  async function triggerExplainImage(srcUrl) {
    const imgEl = findTargetImageElement(srcUrl);
    const effectiveUrl = (srcUrl || imgEl?.currentSrc || imgEl?.src || "").trim();
    const rect = imgEl ? cloneRect(imgEl.getBoundingClientRect()) : null;
    const caption = extractCaptionForImage(imgEl);
    const context = extractContextAroundElement(imgEl);

    let imageDataUrl = "";
    let fallbackImageDataUrl = "";

    // 1. If src is already a raster data URL, use directly
    if (/^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(effectiveUrl)) {
      imageDataUrl = effectiveUrl;
    }

    // 2. Try clean canvas export (works for same-origin / CORS images and rasterizes inline/img SVGs)
    if (!imageDataUrl && imgEl) {
      imageDataUrl = exportImageElToDataUrl(imgEl, 1600);
    }

    // 3. If cross-origin tainted canvas, also grab a visible crop as preview & auth/SVG fallback
    if (!imageDataUrl && rect && rect.width >= 16 && rect.height >= 16) {
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 800;
      const clipped = {
        left: Math.max(0, rect.left),
        top: Math.max(0, rect.top),
        right: Math.min(vw, rect.right),
        bottom: Math.min(vh, rect.bottom),
      };
      clipped.width = clipped.right - clipped.left;
      clipped.height = clipped.bottom - clipped.top;
      if (clipped.width >= 16 && clipped.height >= 16) {
        try {
          fallbackImageDataUrl = await captureViewportCrop(clipped);
        } catch {}
      }
    }

    if (!imageDataUrl && !effectiveUrl && !fallbackImageDataUrl) {
      showToast("未能获取到该图片，可尝试「框选图片 / 图表」功能。");
      return;
    }

    let fallbackTitle = "图片解析";
    if (!caption && effectiveUrl && /^https?:\/\//i.test(effectiveUrl)) {
      try {
        const pathname = new URL(effectiveUrl).pathname;
        const base = decodeURIComponent(pathname.split("/").pop() || "").trim();
        if (base && base.length <= 64) fallbackTitle = base;
      } catch {}
    }

    await startImageExplainSession({
      title: caption || fallbackTitle,
      caption,
      context,
      anchorRect: rect,
      imageDataUrl,
      imageUrl: /^https?:\/\//i.test(effectiveUrl) ? effectiveUrl : "",
      fallbackImageDataUrl,
      previewUrl: imageDataUrl || fallbackImageDataUrl || effectiveUrl,
    });
  }

  // =========================================================================
  // 8.5. Interactive Region Capture Overlay (Supports SVG / Canvas / Charts)
  // =========================================================================
  const captureState = {
    active: false,
    dragging: false,
    startX: 0,
    startY: 0,
    cleanup: null,
  };

  function cancelRegionCapture() {
    if (!captureState.active) return;
    captureState.active = false;
    captureState.dragging = false;
    if (ui.captureOverlay) ui.captureOverlay.classList.add("hidden");
    if (ui.captureBox) ui.captureBox.style.display = "none";
    if (captureState.cleanup) {
      captureState.cleanup();
      captureState.cleanup = null;
    }
  }

  function startRegionCapture() {
    ensureShadowUI();
    if (captureState.active) {
      cancelRegionCapture();
      return;
    }

    captureState.active = true;
    captureState.dragging = false;
    ui.captureBox.style.display = "none";
    ui.captureOverlay.classList.remove("hidden");

    const onMouseDown = (e) => {
      if (e.button !== 0) {
        e.preventDefault();
        cancelRegionCapture();
        return;
      }
      e.preventDefault();
      captureState.dragging = true;
      captureState.startX = e.clientX;
      captureState.startY = e.clientY;
      ui.captureBox.style.display = "block";
      ui.captureBox.style.left = `${e.clientX}px`;
      ui.captureBox.style.top = `${e.clientY}px`;
      ui.captureBox.style.width = "0px";
      ui.captureBox.style.height = "0px";
      ui.captureSize.textContent = "0 × 0";
    };

    const onMouseMove = (e) => {
      if (!captureState.dragging) return;
      const x = Math.min(captureState.startX, e.clientX);
      const y = Math.min(captureState.startY, e.clientY);
      const w = Math.abs(e.clientX - captureState.startX);
      const h = Math.abs(e.clientY - captureState.startY);
      ui.captureBox.style.left = `${x}px`;
      ui.captureBox.style.top = `${y}px`;
      ui.captureBox.style.width = `${w}px`;
      ui.captureBox.style.height = `${h}px`;
      ui.captureSize.textContent = `${Math.round(w)} × ${Math.round(h)}`;
    };

    const onMouseUp = async (e) => {
      if (!captureState.dragging) return;
      const x = Math.min(captureState.startX, e.clientX);
      const y = Math.min(captureState.startY, e.clientY);
      const w = Math.abs(e.clientX - captureState.startX);
      const h = Math.abs(e.clientY - captureState.startY);
      cancelRegionCapture();

      if (w < 16 || h < 16) {
        showToast("框选区域太小，请拖拽框选完整图片或图表。");
        return;
      }

      const rect = { left: x, top: y, right: x + w, bottom: y + h, width: w, height: h };
      try {
        const croppedDataUrl = await captureViewportCrop(rect);
        // Sample underlying DOM element near box center to grab nearby figure caption & context
        const els = document.elementsFromPoint(x + w / 2, y + h / 2);
        const targetEl = els.find((el) => el.id !== "neon-reader-shadow-host" && !el.closest("#neon-reader-shadow-host"));
        const caption = extractCaptionForImage(targetEl?.closest?.("figure")?.querySelector("img") || targetEl);
        const context = extractContextAroundElement(targetEl);

        await startImageExplainSession({
          title: caption || "框选图表解析",
          caption,
          context,
          anchorRect: rect,
          imageDataUrl: croppedDataUrl,
          previewUrl: croppedDataUrl,
        });
      } catch (err) {
        showToast(`框选截屏失败：${err?.message || err}`);
      }
    };

    const onContextMenu = (e) => {
      e.preventDefault();
      cancelRegionCapture();
    };

    ui.captureOverlay.addEventListener("mousedown", onMouseDown);
    window.addEventListener("mousemove", onMouseMove, true);
    window.addEventListener("mouseup", onMouseUp, true);
    ui.captureOverlay.addEventListener("contextmenu", onContextMenu);

    captureState.cleanup = () => {
      ui.captureOverlay.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("mousemove", onMouseMove, true);
      window.removeEventListener("mouseup", onMouseUp, true);
      ui.captureOverlay.removeEventListener("contextmenu", onContextMenu);
    };
  }

  // =========================================================================
  // 9. Message Listener from Popup & Background
  // =========================================================================
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    (async () => {
      if (msg.type === "PING") {
        sendResponse({ ok: true });
        return;
      }
      if (msg.type === "GET_PAGE_STATE") {
        sendResponse({ ok: true, state: getPublicState() });
        return;
      }
      if (msg.type === "TOGGLE_OR_TRANSLATE") {
        await toggleOrTranslate();
        sendResponse({ ok: true, state: getPublicState() });
        return;
      }
      if (msg.type === "SET_MODE") {
        await setDisplayMode(msg.mode);
        sendResponse({ ok: true, state: getPublicState() });
        return;
      }
      if (msg.type === "CANCEL_TRANSLATION") {
        cancelTranslation();
        sendResponse({ ok: true, state: getPublicState() });
        return;
      }
      if (msg.type === "EXPLAIN_SELECTION") {
        await triggerExplainSelection(msg.term || "");
        sendResponse({ ok: true });
        return;
      }
      if (msg.type === "EXPLAIN_IMAGE") {
        await triggerExplainImage(msg.srcUrl || "");
        sendResponse({ ok: true });
        return;
      }
      if (msg.type === "START_REGION_CAPTURE") {
        startRegionCapture();
        sendResponse({ ok: true });
        return;
      }
      if (msg.type === "SETTINGS_UPDATED" && msg.settings) {
        state.settings = { ...state.settings, ...msg.settings };
        const cur = explainState.sessions[explainState.activeIndex];
        if (cur && ui.modelSelect) {
          syncCardModelSelect(cur.model);
        }
        syncFloatingPill();
        sendResponse({ ok: true });
        return;
      }
      sendResponse({ ok: false, error: "Unhandled message" });
    })();
    return true;
  });

  // Initialize passive UI (NEVER auto-translates!)
  // If re-injected after an extension reload on an already-translated page, preserve state cleanly
  const existingTranslated = document.querySelector(".nr-trans-block:not(.nr-loading)");
  if (existingTranslated) {
    state.hasTranslations = true;
    const root = document.documentElement;
    const restoredMode = root.classList.contains("nr-mode-zh")
      ? "zh"
      : root.classList.contains("nr-mode-bilingual")
      ? "bilingual"
      : "en";
    applyModeClass(restoredMode);
  } else {
    applyModeClass("en");
  }
  loadSettings();
})();
