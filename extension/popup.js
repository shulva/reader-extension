const els = {
  bridgeStatus: document.getElementById("bridgeStatus"),
  btnTranslate: document.getElementById("btnTranslate"),
  btnTranslateText: document.getElementById("btnTranslateText"),
  progressWrap: document.getElementById("progressWrap"),
  progressBar: document.getElementById("progressBar"),
  progressText: document.getElementById("progressText"),
  btnCancel: document.getElementById("btnCancel"),
  btnCaptureRegion: document.getElementById("btnCaptureRegion"),
  modeButtons: Array.from(document.querySelectorAll(".mode-btn")),
  translateModel: document.getElementById("translateModel"),
  explainModel: document.getElementById("explainModel"),
  bridgeUrl: document.getElementById("bridgeUrl"),
  showFloatingBtn: document.getElementById("showFloatingBtn"),
  errorBanner: document.getElementById("errorBanner"),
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

async function checkBridgeHealth(bridgeUrl) {
  setBridgeStatus("checking", "检查中…");
  const res = await chrome.runtime.sendMessage({ type: "CHECK_HEALTH", bridgeUrl });
  if (res?.ok) {
    setBridgeStatus("ok", "Neon 就绪");
    showError("");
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
  els.translateModel.value = settings.translateModel || "gemini-4-neon-low";
  els.explainModel.value = settings.explainModel || "gemini-4-neon-medium";
  els.bridgeUrl.value = settings.bridgeUrl || "http://127.0.0.1:18765";
  els.showFloatingBtn.checked = settings.showFloatingBtn !== false;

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
