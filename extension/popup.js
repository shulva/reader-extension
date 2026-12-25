const els = {
  bridgeStatus: document.getElementById("bridgeStatus"),
  btnTranslate: document.getElementById("btnTranslate"),
  btnTranslateText: document.getElementById("btnTranslateText"),
  progressWrap: document.getElementById("progressWrap"),
  progressBar: document.getElementById("progressBar"),
  progressText: document.getElementById("progressText"),
  btnCancel: document.getElementById("btnCancel"),
  btnCaptureRegion: document.getElementById("btnCaptureRegion"),
  btnRefreshModels: document.getElementById("btnRefreshModels"),
  modeButtons: Array.from(document.querySelectorAll(".mode-btn")),
  translateModel: document.getElementById("translateModel"),
  explainModel: document.getElementById("explainModel"),
  bridgeUrl: document.getElementById("bridgeUrl"),
  showFloatingBtn: document.getElementById("showFloatingBtn"),
  errorBanner: document.getElementById("errorBanner"),
};

const FALLBACK_CATALOG = {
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

let currentPageState = {
  status: "idle",
  mode: "en",
  hasTranslations: false,
  doneBlocks: 0,
  totalBlocks: 0,
  lastError: "",
};
let pollTimer = null;

function showError(msg) {
  if (!msg) {
    els.errorBanner.classList.add("hidden");
    els.errorBanner.textContent = "";
    return;
  }
  els.errorBanner.textContent = msg;
  els.errorBanner.classList.remove("hidden");
}

function setBridgeStatus(state, text) {
  els.bridgeStatus.classList.remove("status-checking", "status-ok", "status-err");
  els.bridgeStatus.classList.add(`status-${state}`);
  els.bridgeStatus.querySelector(".status-text").textContent = text;
}

function normalizeSelectedModel(val, catalog) {
  const raw = String(val || "").trim();
  const allIds = [];
  for (const g of catalog?.groups || []) {
    for (const m of g.models || []) allIds.push(m.id);
  }
  if (!raw) return allIds[0] || "agy:gemini-4-neon-low";
  if (allIds.includes(raw)) return raw;
  if (allIds.includes(`agy:${raw}`)) return `agy:${raw}`;
  // Migrate legacy gpt-low / gpt-medium / gpt-high to first codex model with that effort
  const legacyGpt = /^gpt-(low|medium|high|xhigh)$/.exec(raw);
  if (legacyGpt) {
    const match = allIds.find((id) => id.startsWith("codex:") && id.endsWith(`@${legacyGpt[1]}`));
    if (match) return match;
  }
  return raw;
}

function populateModelSelect(selectEl, catalog, preferredValue) {
  const effectiveCatalog = catalog?.groups?.length ? catalog : FALLBACK_CATALOG;
  const targetVal = normalizeSelectedModel(preferredValue, effectiveCatalog);
  selectEl.innerHTML = "";
  let found = false;

  for (const group of effectiveCatalog.groups) {
    if (!group.models || group.models.length === 0) continue;
    const og = document.createElement("optgroup");
    og.label = group.label || group.backend;
    for (const m of group.models) {
      const opt = document.createElement("option");
      opt.value = m.id;
      opt.textContent = m.label || m.id;
      if (m.id === targetVal) found = true;
      og.appendChild(opt);
    }
    selectEl.appendChild(og);
  }

  if (!found && targetVal) {
    const customOpt = document.createElement("option");
    customOpt.value = targetVal;
    customOpt.textContent = targetVal;
    selectEl.insertBefore(customOpt, selectEl.firstChild);
  }
  selectEl.value = targetVal;
}

function applyModelCatalog(catalog, translateModel, explainModel) {
  populateModelSelect(els.translateModel, catalog, translateModel || els.translateModel.value);
  populateModelSelect(els.explainModel, catalog, explainModel || els.explainModel.value);
}

async function checkBridgeHealth(bridgeUrl) {
  setBridgeStatus("checking", "检查中…");
  const res = await chrome.runtime.sendMessage({ type: "CHECK_HEALTH", bridgeUrl });
  if (res?.ok) {
    const backends = res?.data?.backends || {};
    const hasAgy = Boolean(backends.agy || res?.data?.agy_path);
    const hasCodex = Boolean(backends.codex || res?.data?.codex_path);
    const label = hasAgy && hasCodex ? "agy + codex 就绪" : hasCodex ? "codex 就绪" : "agy 就绪";
    const gptModel = res?.data?.gpt_model ? ` (${res.data.gpt_model})` : "";
    els.bridgeStatus.title = `Antigravity (agy): ${hasAgy ? "就绪" : "未找到"} | Codex (GPT): ${hasCodex ? "就绪" + gptModel : "未找到"}`;
    setBridgeStatus("ok", label);
    showError("");
    if (res?.data?.model_catalog?.groups?.length) {
      applyModelCatalog(res.data.model_catalog);
    }
  } else {
    setBridgeStatus("err", "桥接未启动");
    showError(
      `未连接到本地桥接服务：${res?.error || "未知错误"}\n请先运行：~/neon-reader-extension/bridge/start_bridge.sh start`
    );
  }
}

function renderPageState(st) {
  currentPageState = { ...currentPageState, ...st };

  const translating = currentPageState.status === "translating";
  if (translating) {
    els.btnTranslate.disabled = true;
    els.btnTranslateText.textContent = "正在翻译页面…";
    els.progressWrap.classList.remove("hidden");
    const total = Math.max(1, currentPageState.totalBlocks || 1);
    const pct = Math.min(100, Math.round((currentPageState.doneBlocks / total) * 100));
    els.progressBar.style.width = `${pct}%`;
    els.progressText.textContent = `已完成 ${currentPageState.doneBlocks} / ${currentPageState.totalBlocks} 段 (${pct}%)`;
  } else {
    els.btnTranslate.disabled = false;
    els.progressWrap.classList.add("hidden");
    if (currentPageState.hasTranslations) {
      els.btnTranslateText.textContent =
        currentPageState.mode === "en" ? "切换回双语对照" : "切换为英文原文";
    } else {
      els.btnTranslateText.textContent = "翻译当前页面";
    }
  }

  for (const btn of els.modeButtons) {
    btn.classList.toggle("active", btn.dataset.mode === currentPageState.mode);
  }

  if (currentPageState.lastError) {
    showError(currentPageState.lastError);
  }
}

async function relay(payload) {
  return chrome.runtime.sendMessage({ type: "RELAY_TO_ACTIVE_TAB", payload });
}

async function refreshPageState() {
  const res = await relay({ type: "GET_PAGE_STATE" });
  if (res?.ok && res.state) {
    renderPageState(res.state);
    if (res.state.status === "translating" && !pollTimer) {
      pollTimer = setInterval(refreshPageState, 450);
    } else if (res.state.status !== "translating" && pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  } else if (res?.error) {
    els.btnTranslate.disabled = true;
    showError(res.error);
  }
}

async function init() {
  const res = await chrome.runtime.sendMessage({ type: "GET_SETTINGS" });
  const settings = res?.settings || {};
  els.bridgeUrl.value = settings.bridgeUrl || "http://127.0.0.1:18765";
  els.showFloatingBtn.checked = settings.showFloatingBtn !== false;
  applyModelCatalog(
    settings.modelCatalog || FALLBACK_CATALOG,
    settings.translateModel || "agy:gemini-4-neon-low",
    settings.explainModel || "agy:gemini-4-neon-medium"
  );

  await Promise.all([checkBridgeHealth(els.bridgeUrl.value), refreshPageState()]);
}

els.btnTranslate.addEventListener("click", async () => {
  showError("");
  const res = await relay({ type: "TOGGLE_OR_TRANSLATE" });
  if (res?.ok && res.state) {
    renderPageState(res.state);
    if (res.state.status === "translating" && !pollTimer) {
      pollTimer = setInterval(refreshPageState, 450);
    }
  } else if (res?.error) {
    showError(res.error);
  }
});

els.btnCancel.addEventListener("click", async () => {
  const res = await relay({ type: "CANCEL_TRANSLATION" });
  if (res?.ok && res.state) {
    renderPageState(res.state);
  }
});

els.btnCaptureRegion.addEventListener("click", async () => {
  showError("");
  const res = await relay({ type: "START_REGION_CAPTURE" });
  if (res?.ok) {
    window.close();
  } else if (res?.error) {
    showError(res.error);
  }
});

els.btnRefreshModels.addEventListener("click", async () => {
  els.btnRefreshModels.textContent = "拉取中…";
  els.btnRefreshModels.disabled = true;
  try {
    const res = await chrome.runtime.sendMessage({
      type: "FETCH_MODELS",
      bridgeUrl: els.bridgeUrl.value.trim(),
      refresh: true,
    });
    if (res?.ok && res.catalog?.groups?.length) {
      applyModelCatalog(res.catalog);
      showError("");
    } else if (res?.error) {
      showError(`刷新模型列表失败：${res.error}`);
    }
  } finally {
    els.btnRefreshModels.textContent = "↻ 刷新模型";
    els.btnRefreshModels.disabled = false;
  }
});

for (const btn of els.modeButtons) {
  btn.addEventListener("click", async () => {
    const mode = btn.dataset.mode;
    showError("");
    const res = await relay({ type: "SET_MODE", mode });
    if (res?.ok && res.state) {
      renderPageState(res.state);
      if (res.state.status === "translating" && !pollTimer) {
        pollTimer = setInterval(refreshPageState, 450);
      }
    } else if (res?.error) {
      showError(res.error);
    }
  });
}

async function persistSettings() {
  const patch = {
    translateModel: els.translateModel.value,
    explainModel: els.explainModel.value,
    bridgeUrl: els.bridgeUrl.value.trim() || "http://127.0.0.1:18765",
    showFloatingBtn: els.showFloatingBtn.checked,
  };
  await chrome.runtime.sendMessage({ type: "SAVE_SETTINGS", patch });
  await checkBridgeHealth(patch.bridgeUrl);
}

els.translateModel.addEventListener("change", persistSettings);
els.explainModel.addEventListener("change", persistSettings);
els.showFloatingBtn.addEventListener("change", persistSettings);
els.bridgeUrl.addEventListener("change", persistSettings);

window.addEventListener("unload", () => {
  if (pollTimer) clearInterval(pollTimer);
});

init();
