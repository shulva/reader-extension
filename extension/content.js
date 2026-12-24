(() => {
  if (window.__NEON_READER_LOADED__) return;
  window.__NEON_READER_LOADED__ = true;

  // =========================================================================
  // 1. State & Settings
  // =========================================================================
  const state = {
    status: "idle", // idle | translating | done | error
    mode: "en", // en | bilingual | zh
    hasTranslations: false,
    totalBlocks: 0,
    doneBlocks: 0,
    lastError: "",
    settings: {
      bridgeUrl: "http://127.0.0.1:18765",
      translateModel: "gemini-4-neon-low",
      explainModel: "gemini-4-neon-medium",
      showFloatingBtn: true,
    },
  };

  let activeTranslatePorts = new Set();
  let translateRunId = 0;

  // Explanation drawer state
  const explainState = {
    open: false,
    streaming: false,
    port: null,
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
    transEl.textContent = "Neon 翻译中…";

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

      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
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
          model: state.settings.translateModel || "gemini-4-neon-low",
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
  // 5. Context & Anchor Extraction for Tech Explanation
  // =========================================================================
  let lastSelectionRect = null;
  let lastContextPoint = null;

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
      const r = readCurrentSelectionRect();
      if (r) lastSelectionRect = r;
    },
    true
  );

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
  // 6. Safe Lightweight Markdown Renderer (for Explanation Drawer)
  // =========================================================================
  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function renderInlineMd(raw) {
    let s = escapeHtml(raw);
    // Inline code first (protect content)
    const codeTokens = [];
    s = s.replace(/`([^`\n]+)`/g, (_m, code) => {
      const idx = codeTokens.length;
      codeTokens.push(`<code class="nr-inline-code">${code}</code>`);
      return `\u0000CODE${idx}\u0000`;
    });
    // Bold + italic
    s = s.replace(/\*\*\*([^*]+)\*\*\*/g, "<strong><em>$1</em></strong>");
    s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    s = s.replace(/\*([^*\n]+)\*/g, "<em>$1</em>");
    // Links [text](url)
    s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
    // Restore inline code
    s = s.replace(/\u0000CODE(\d+)\u0000/g, (_m, i) => codeTokens[Number(i)] || "");
    return s;
  }

  function renderMarkdown(md) {
    if (!md) return "";
    const lines = md.replace(/\r\n/g, "\n").split("\n");
    const html = [];
    let inCode = false;
    let codeLang = "";
    let codeLines = [];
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

      if (line.trim().startsWith("```")) {
        closeList();
        flushTable();
        if (!inCode) {
          inCode = true;
          codeLang = line.trim().slice(3).trim();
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

      if (!line.trim()) {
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
      if (/^([-*_]){3,}\s*$/.test(line.trim())) {
        closeList();
        html.push("<hr />");
        continue;
      }

      // Blockquote
      if (line.trim().startsWith(">")) {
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
      width: 500px;
      max-width: calc(100vw - 24px);
      max-height: min(680px, calc(100vh - 24px));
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
      font-size: 12.5px;
      color: #475569;
      font-weight: 600;
      display: flex;
      align-items: center;
      gap: 7px;
      margin-bottom: 4px;
    }

    .nr-badge {
      display: inline-block;
      padding: 1px 8px;
      border-radius: 999px;
      font-size: 11.5px;
      font-weight: 600;
      background: #eff6ff;
      color: #1d4ed8;
      border: 1px solid #bfdbfe;
    }

    .nr-term-title {
      font-size: 19px;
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
      gap: 5px;
      flex-shrink: 0;
    }

    .nr-icon-btn {
      border: 1px solid #d5dfee;
      background: #ffffff;
      color: #334155;
      border-radius: 7px;
      padding: 5px 10px;
      font-size: 13px;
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
      padding: 5px 9px;
      font-size: 13px;
      outline: none;
      cursor: pointer;
    }

    .nr-model-select:focus {
      border-color: #2563eb;
    }

    .nr-meta-info {
      font-size: 12.5px;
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
      max-width: 160px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      border: 1px solid #d5dfee;
      background: #ffffff;
      color: #475569;
      border-radius: 999px;
      padding: 4px 11px;
      font-size: 12.5px;
      cursor: pointer;
    }

    .nr-history-chip.active {
      background: #eff6ff;
      border-color: #93c5fd;
      color: #1d4ed8;
      font-weight: 600;
    }

    .nr-context-box {
      padding: 9px 16px;
      background: #f8fafc;
      border-bottom: 1px solid #e6ecf5;
      font-size: 13.5px;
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
      margin-top: 7px;
      max-height: 110px;
      overflow-y: auto;
      line-height: 1.55;
      color: #334155;
      border-left: 3px solid #93c5fd;
      padding-left: 10px;
    }

    .nr-drawer-body {
      flex: 1;
      overflow-y: auto;
      padding: 16px 18px 20px;
      font-size: 16px;
      line-height: 1.8;
      color: #1e293b;
      background: #ffffff;
      display: flex;
      flex-direction: column;
      gap: 15px;
      user-select: text;
    }

    .nr-msg {
      display: flex;
      flex-direction: column;
      gap: 7px;
    }

    .nr-msg-user {
      align-self: flex-end;
      max-width: 88%;
      background: #eff6ff;
      border: 1px solid #bfdbfe;
      color: #1e3a8a;
      padding: 9px 14px;
      border-radius: 12px 12px 3px 12px;
      font-size: 15px;
      line-height: 1.55;
    }

    .nr-md h1, .nr-md h2, .nr-md h3, .nr-md h4 {
      color: #0f172a;
      margin: 14px 0 7px;
      line-height: 1.4;
      font-weight: 700;
    }
    .nr-md h1:first-child, .nr-md h2:first-child, .nr-md h3:first-child {
      margin-top: 0;
    }
    .nr-md h1 { font-size: 19px; }
    .nr-md h2 { font-size: 18px; }
    .nr-md h3 {
      font-size: 17px;
      color: #1d4ed8;
    }
    .nr-md h4 { font-size: 16px; }
    .nr-md p {
      margin: 8px 0;
    }
    .nr-md ul, .nr-md ol {
      margin: 8px 0 10px 22px;
      padding: 0;
    }
    .nr-md li {
      margin: 5px 0;
    }
    .nr-md strong {
      color: #0f172a;
      font-weight: 700;
    }
    .nr-md blockquote {
      margin: 10px 0;
      padding: 8px 12px;
      border-left: 3.5px solid #3b82f6;
      background: #f0f6ff;
      border-radius: 0 8px 8px 0;
      color: #334155;
    }
    .nr-md hr {
      border: none;
      border-top: 1px solid #e2e8f0;
      margin: 12px 0;
    }
    .nr-md a {
      color: #2563eb;
      text-decoration: underline;
    }
    .nr-inline-code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 14px;
      background: #f1f5f9;
      color: #0f4c81;
      padding: 2px 6px;
      border-radius: 5px;
      border: 1px solid #dce4f0;
    }
    .nr-code-wrap {
      margin: 10px 0;
      border-radius: 9px;
      overflow: hidden;
      border: 1px solid #dce4f0;
      background: #f8fafc;
    }
    .nr-code-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 5px 11px;
      background: #eef2f7;
      border-bottom: 1px solid #dce4f0;
      font-size: 12.5px;
      color: #475569;
    }
    .nr-code-copy {
      background: none;
      border: none;
      color: #2563eb;
      cursor: pointer;
      font-size: 12.5px;
      font-weight: 500;
      padding: 1px 5px;
    }
    .nr-code-wrap pre {
      margin: 0;
      padding: 11px 14px;
      overflow-x: auto;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 14px;
      line-height: 1.6;
      color: #1e293b;
    }
    .nr-table-wrap {
      overflow-x: auto;
      margin: 10px 0;
    }
    .nr-md table {
      width: 100%;
      border-collapse: collapse;
      font-size: 14.5px;
    }
    .nr-md th, .nr-md td {
      border: 1px solid #d5dfee;
      padding: 7px 10px;
      text-align: left;
    }
    .nr-md th {
      background: #f1f5f9;
      color: #0f172a;
      font-weight: 600;
    }

    .nr-streaming-indicator {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      font-size: 14px;
      color: #2563eb;
      padding: 6px 0;
    }

    .nr-dot-pulse {
      width: 9px;
      height: 9px;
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
      padding: 11px 14px;
      font-size: 14px;
      line-height: 1.55;
      white-space: pre-wrap;
    }

    .nr-drawer-footer {
      padding: 11px 14px;
      border-top: 1px solid #e6ecf5;
      background: #f8fafc;
      display: flex;
      gap: 9px;
      align-items: flex-end;
      flex-shrink: 0;
    }

    .nr-followup-input {
      flex: 1;
      background: #ffffff;
      color: #1e293b;
      border: 1px solid #cbd5e1;
      border-radius: 9px;
      padding: 9px 12px;
      font-size: 14.5px;
      font-family: inherit;
      resize: none;
      max-height: 96px;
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
      padding: 9px 15px;
      font-size: 14.5px;
      font-weight: 600;
      cursor: pointer;
      white-space: nowrap;
    }

    .nr-send-btn:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }
  `;

  function positionCardNearAnchor(anchorRect) {
    ensureShadowUI();
    const margin = 12;
    const gap = 14;
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    const defaultW = Math.min(500, vw - margin * 2);
    const preferredH = Math.min(640, vh - margin * 2);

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

  function ensureShadowUI() {
    if (shadowRoot) return;
    const host = document.createElement("div");
    host.id = "neon-reader-shadow-host";
    document.documentElement.appendChild(host);
    shadowRoot = host.attachShadow({ mode: "open" });

    shadowRoot.innerHTML = `
      <style>${SHADOW_CSS}</style>
      <div id="nrPill" class="nr-pill hidden"></div>
      <div id="nrToast" class="nr-toast"></div>
      <aside id="nrDrawer" class="nr-drawer" aria-label="Gemini Neon 技术要点讲解">
        <div id="nrResizeHandle" class="nr-resize-handle" title="拖拽调整大小"></div>
        <div id="nrDrawerHeader" class="nr-drawer-header" title="按住标题栏可拖动位置">
          <div class="nr-header-top">
            <div class="nr-title-wrap">
              <div class="nr-kicker">
                <span>技术要点讲解</span>
                <span class="nr-badge">Gemini 4 Neon</span>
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
            <select id="nrModelSelect" class="nr-model-select" title="切换讲解深度">
              <option value="gemini-4-neon-low">Neon Low · 快速</option>
              <option value="gemini-4-neon-medium">Neon Medium · 均衡</option>
              <option value="gemini-4-neon-high">Neon High · 深度</option>
            </select>
            <span id="nrMetaInfo" class="nr-meta-info"></span>
          </div>
          <div id="nrHistoryBar" class="nr-history-bar hidden"></div>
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
      drawer: shadowRoot.getElementById("nrDrawer"),
      drawerHeader: shadowRoot.getElementById("nrDrawerHeader"),
      resizeHandle: shadowRoot.getElementById("nrResizeHandle"),
      termTitle: shadowRoot.getElementById("nrTermTitle"),
      copyBtn: shadowRoot.getElementById("nrCopyBtn"),
      retryBtn: shadowRoot.getElementById("nrRetryBtn"),
      closeBtn: shadowRoot.getElementById("nrCloseBtn"),
      modelSelect: shadowRoot.getElementById("nrModelSelect"),
      metaInfo: shadowRoot.getElementById("nrMetaInfo"),
      historyBar: shadowRoot.getElementById("nrHistoryBar"),
      contextBox: shadowRoot.getElementById("nrContextBox"),
      contextText: shadowRoot.getElementById("nrContextText"),
      drawerBody: shadowRoot.getElementById("nrDrawerBody"),
      followupInput: shadowRoot.getElementById("nrFollowupInput"),
      sendBtn: shadowRoot.getElementById("nrSendBtn"),
    };

    // Close button & Escape key
    ui.closeBtn.addEventListener("click", closeDrawer);
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && explainState.open) {
        closeDrawer();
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
        <button class="nr-pill-btn primary" data-act="translate" type="button" title="点击使用 Gemini 4 Neon 翻译页面 (Alt+T)">译 翻译</button>
        ${explainState.sessions.length > 0 ? '<button class="nr-pill-btn" data-act="drawer" type="button" title="打开技术讲解抽屉">讲解</button>' : ""}
      `;
    } else {
      ui.pill.innerHTML = `
        <button class="nr-pill-btn ${state.mode === "en" ? "active" : ""}" data-act="mode-en" type="button">原文</button>
        <button class="nr-pill-btn ${state.mode === "bilingual" ? "active" : ""}" data-act="mode-bilingual" type="button">双语</button>
        <button class="nr-pill-btn ${state.mode === "zh" ? "active" : ""}" data-act="mode-zh" type="button">译文</button>
        <span class="nr-pill-divider"></span>
        <button class="nr-pill-btn" data-act="more" type="button" title="翻译新出现的段落">↻</button>
        ${explainState.sessions.length > 0 ? '<button class="nr-pill-btn" data-act="drawer" type="button" title="打开技术讲解抽屉">讲解</button>' : ""}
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
    if (explainState.port) {
      try {
        explainState.port.postMessage({ type: "CANCEL" });
        explainState.port.disconnect();
      } catch {}
      explainState.port = null;
    }
    explainState.streaming = false;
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
      chip.textContent = sess.term;
      chip.title = sess.term;
      chip.addEventListener("click", () => {
        stopExplainStream();
        explainState.activeIndex = idx;
        renderActiveExplainSession();
      });
      ui.historyBar.appendChild(chip);
    });
  }

  function renderActiveExplainSession() {
    ensureShadowUI();
    const session = explainState.sessions[explainState.activeIndex];
    if (!session) return;

    ui.termTitle.textContent = session.term;
    ui.modelSelect.value = session.model;
    ui.metaInfo.textContent = explainState.streaming
      ? "Gemini 4 Neon 思考与生成中…"
      : session.duration
      ? `耗时 ${session.duration}s`
      : "";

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
      } else {
        parts.push(`<div class="nr-msg nr-md">${renderMarkdown(m.content)}</div>`);
      }
    });

    if (explainState.streaming) {
      parts.push(
        `<div class="nr-streaming-indicator"><span class="nr-dot-pulse"></span><span>正在流式输出…</span></div>`
      );
    }

    if (session.error) {
      parts.push(`<div class="nr-err-box">${escapeHtml(session.error)}</div>`);
    }

    ui.drawerBody.innerHTML = parts.join("\n");
    ui.drawerBody.scrollTop = ui.drawerBody.scrollHeight;
    ui.sendBtn.disabled = explainState.streaming;
  }

  function streamExplainForSession(session, followUpQuestion = "") {
    stopExplainStream();
    explainState.streaming = true;
    session.error = "";

    const historyForApi = session.messages.map((m) => ({ role: m.role, content: m.content }));
    if (followUpQuestion) {
      session.messages.push({ role: "user", content: followUpQuestion });
    }

    const assistantMsg = { role: "assistant", content: "" };
    session.messages.push(assistantMsg);
    renderActiveExplainSession();

    const port = chrome.runtime.connect({ name: "neon-explain-stream" });
    explainState.port = port;

    port.onMessage.addListener((msg) => {
      if (explainState.port !== port) return;
      if (msg.event === "delta" && msg.data?.text) {
        assistantMsg.content += msg.data.text;
        renderActiveExplainSession();
      } else if (msg.event === "done") {
        if (!assistantMsg.content && msg.data?.fullText) {
          assistantMsg.content = msg.data.fullText;
        }
        session.duration = msg.data?.duration || "";
        explainState.streaming = false;
        explainState.port = null;
        renderActiveExplainSession();
      } else if (msg.event === "error") {
        session.error = msg.data?.error || "技术要点讲解失败";
        if (!assistantMsg.content) {
          session.messages.pop();
        }
        explainState.streaming = false;
        explainState.port = null;
        renderActiveExplainSession();
      }
    });

    port.onDisconnect.addListener(() => {
      if (explainState.port === port) {
        explainState.streaming = false;
        explainState.port = null;
        renderActiveExplainSession();
      }
    });

    port.postMessage({
      type: "START",
      payload: {
        term: session.term,
        context: session.context,
        pageTitle: session.pageTitle,
        pageUrl: session.pageUrl,
        model: session.model,
        history: historyForApi,
        question: followUpQuestion,
      },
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
      term: captured.term.slice(0, 180),
      context: captured.context,
      anchorRect: captured.anchorRect,
      pageTitle: captured.pageTitle,
      pageUrl: captured.pageUrl,
      model: state.settings.explainModel || "gemini-4-neon-medium",
      messages: [],
      duration: "",
      error: "",
    };

    explainState.sessions.unshift(session);
    if (explainState.sessions.length > 10) explainState.sessions.pop();
    explainState.activeIndex = 0;

    openDrawer(captured.anchorRect);
    syncFloatingPill();
    streamExplainForSession(session, "");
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
      if (msg.type === "SETTINGS_UPDATED" && msg.settings) {
        state.settings = { ...state.settings, ...msg.settings };
        syncFloatingPill();
        sendResponse({ ok: true });
        return;
      }
      sendResponse({ ok: false, error: "Unhandled message" });
    })();
    return true;
  });

  // Initialize passive UI (NEVER auto-translates!)
  applyModeClass("en");
  loadSettings();
})();
