#!/usr/bin/env python3
"""
Neon Reader Local Bridge Server
Exposes a localhost-only HTTP/SSE API backed by the local Antigravity CLI (`agy`)
using Gemini 4 Neon models, with zero third-party Python dependencies.
"""

from __future__ import annotations

import base64
import collections
import hashlib
import json
import os
import queue
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
import urllib.request
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

HOST = os.environ.get("NEON_BRIDGE_HOST", "127.0.0.1")
PORT = int(os.environ.get("NEON_BRIDGE_PORT", "18765"))
MAX_CONCURRENT_AGY = int(os.environ.get("NEON_BRIDGE_CONCURRENCY", "4"))
AGY_TIMEOUT_SECS = int(os.environ.get("NEON_BRIDGE_TIMEOUT", "180"))
AGY_CWD = os.environ.get("NEON_BRIDGE_AGY_CWD", "/tmp/neon-reader-agy-cwd")
IMAGE_CACHE_DIR = os.path.join(AGY_CWD, "images")
MAX_IMAGE_BYTES = 12 * 1024 * 1024
IMAGE_ID_RE = re.compile(r"^[a-zA-Z0-9._-]{4,80}$")
DATA_URL_RE = re.compile(r"^data:(image/[a-zA-Z0-9.+-]+);base64,(.+)$", re.DOTALL)

ALLOWED_MODELS = {
    "gemini-4-neon-low",
    "gemini-4-neon-medium",
    "gemini-4-neon-high",
    "gemini-4-neon-xhigh",
}
DEFAULT_TRANSLATE_MODEL = "gemini-4-neon-low"
DEFAULT_EXPLAIN_MODEL = "gemini-4-neon-medium"

ITEM_MARKER_RE = re.compile(r"<<<ITEM:([^>\r\n]+)>>>")
END_MARKER = "<<<END>>>"


def find_agy_binary() -> str | None:
    env_path = os.environ.get("AGY_BIN")
    if env_path and os.path.isfile(env_path) and os.access(env_path, os.X_OK):
        return env_path
    found = shutil.which("agy")
    if found:
        return found
    home_bin = Path.home() / ".local" / "bin" / "agy"
    if home_bin.is_file() and os.access(home_bin, os.X_OK):
        return str(home_bin)
    return None


class LRUCache:
    def __init__(self, maxsize: int = 2000) -> None:
        self._maxsize = maxsize
        self._data: collections.OrderedDict[tuple[str, str], str] = collections.OrderedDict()
        self._lock = threading.Lock()

    def get(self, key: tuple[str, str]) -> str | None:
        with self._lock:
            val = self._data.get(key)
            if val is not None:
                self._data.move_to_end(key)
            return val

    def set(self, key: tuple[str, str], value: str) -> None:
        with self._lock:
            self._data[key] = value
            self._data.move_to_end(key)
            while len(self._data) > self._maxsize:
                self._data.popitem(last=False)

    def __len__(self) -> int:
        with self._lock:
            return len(self._data)


TRANSLATION_CACHE = LRUCache(maxsize=3000)
AGY_SEMAPHORE = threading.Semaphore(MAX_CONCURRENT_AGY)


def _detect_image_ext(data: bytes, mime: str = "") -> str | None:
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return ".png"
    if data.startswith(b"\xff\xd8\xff"):
        return ".jpg"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return ".webp"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return ".gif"
    mime_l = (mime or "").lower().split(";")[0].strip()
    if mime_l == "image/png":
        return ".png"
    if mime_l in ("image/jpeg", "image/jpg"):
        return ".jpg"
    if mime_l == "image/webp":
        return ".webp"
    if mime_l == "image/gif":
        return ".gif"
    return None


def _cleanup_image_cache() -> None:
    try:
        os.makedirs(IMAGE_CACHE_DIR, exist_ok=True)
        now = time.time()
        files = []
        for entry in os.scandir(IMAGE_CACHE_DIR):
            if not entry.is_file():
                continue
            try:
                st = entry.stat()
                if now - st.st_mtime > 24 * 3600:
                    os.unlink(entry.path)
                else:
                    files.append((st.st_mtime, entry.path))
            except OSError:
                pass
        if len(files) > 150:
            files.sort()
            for _, p in files[:-100]:
                try:
                    os.unlink(p)
                except OSError:
                    pass
    except Exception:
        pass


def _save_image_bytes(data: bytes, mime: str = "") -> tuple[str, str]:
    if not data or len(data) > MAX_IMAGE_BYTES:
        raise ValueError("图片为空或体积超过 12MB 限制")
    ext = _detect_image_ext(data, mime)
    if not ext:
        raise ValueError("不支持的图片格式（仅支持 PNG / JPEG / WebP / GIF 位图）")
    os.makedirs(IMAGE_CACHE_DIR, exist_ok=True)
    digest = hashlib.sha256(data).hexdigest()[:20]
    image_id = f"img_{digest}{ext}"
    abs_path = os.path.join(IMAGE_CACHE_DIR, image_id)
    if not os.path.isfile(abs_path):
        with open(abs_path, "wb") as f:
            f.write(data)
    else:
        try:
            os.utime(abs_path, None)
        except OSError:
            pass
    _cleanup_image_cache()
    return image_id, abs_path


def _decode_data_url(data_url: str) -> tuple[bytes, str]:
    m = DATA_URL_RE.match(data_url.strip())
    if not m:
        raise ValueError("无效的 imageDataUrl 格式")
    mime = m.group(1).lower()
    raw_b64 = m.group(2)
    try:
        data = base64.b64decode(raw_b64, validate=False)
    except Exception as e:
        raise ValueError(f"Base64 图片解码失败: {e}") from e
    return data, mime


def _download_image_url(url: str, referer: str = "") -> tuple[bytes, str]:
    if not re.match(r"^https?://", url, re.IGNORECASE):
        raise ValueError("仅支持 http/https 图片地址")
    headers = {
        "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "Accept": "image/avif,image/webp,image/png,image/jpeg,*/*;q=0.8",
    }
    if referer and re.match(r"^https?://", referer, re.IGNORECASE):
        headers["Referer"] = referer
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=15) as resp:
        mime = resp.headers.get("Content-Type", "")
        chunks = []
        total = 0
        while True:
            buf = resp.read(65536)
            if not buf:
                break
            total += len(buf)
            if total > MAX_IMAGE_BYTES:
                raise ValueError("远程图片超过 12MB 限制")
            chunks.append(buf)
        return b"".join(chunks), mime


def resolve_or_store_image(
    image_id: str = "",
    image_data_url: str = "",
    image_url: str = "",
    fallback_data_url: str = "",
    page_url: str = "",
) -> tuple[str, str]:
    """Return (image_id, abs_file_path) for an existing or newly supplied image."""
    if image_id and IMAGE_ID_RE.match(image_id):
        candidate = os.path.join(IMAGE_CACHE_DIR, image_id)
        if os.path.isfile(candidate):
            return image_id, candidate

    last_err: Exception | None = None

    # 1. Prefer direct base64 image data if provided (highest reliability, works for screenshots & auth pages)
    if image_data_url:
        try:
            data, mime = _decode_data_url(image_data_url)
            return _save_image_bytes(data, mime)
        except Exception as e:
            last_err = e

    # 2. Try downloading original remote URL (higher resolution for thumbnails)
    if image_url:
        try:
            data, mime = _download_image_url(image_url, referer=page_url)
            return _save_image_bytes(data, mime)
        except Exception as e:
            last_err = e

    # 3. Fallback to viewport-captured crop if remote download failed or returned SVG/HTML
    if fallback_data_url:
        try:
            data, mime = _decode_data_url(fallback_data_url)
            return _save_image_bytes(data, mime)
        except Exception as e:
            last_err = e

    raise ValueError(f"无法读取或保存目标图片：{last_err or '缺少图片数据'}")


def build_translate_prompt(items: list[dict[str, str]], page_title: str = "") -> str:
    title_line = f"Article title: {page_title.strip()}\n" if page_title.strip() else ""
    blocks = []
    for it in items:
        item_id = str(it["id"]).strip()
        text = str(it["text"]).strip()
        blocks.append(f"<<<ITEM:{item_id}>>>\n{text}")
    joined = "\n\n".join(blocks)
    return (
        "IMPORTANT: Do NOT call any tools, do NOT inspect files, do NOT run commands. "
        "Respond directly with ONLY the translated blocks in the exact required format.\n\n"
        "You are an expert technical translator translating English web articles (CS, AI, systems, "
        "engineering, science, general) into natural, accurate, idiomatic Simplified Chinese.\n"
        f"{title_line}"
        "Rules:\n"
        "1. Translate every block accurately and fluently into Simplified Chinese.\n"
        "2. Keep well-known technical acronyms, API/code identifiers, library names, and inline formulas "
        "natural for Chinese engineers (e.g., Transformer, KV Cache, CUDA, Attention, O(n^2)).\n"
        "3. Preserve exact output markers `<<<ITEM:ID>>>` for every ID in order, followed by ONLY its "
        "Chinese translation on the next line(s), and finish with `<<<END>>>`.\n"
        "4. Do NOT add markdown code fences, explanations, or extra commentary outside the markers.\n\n"
        f"{joined}\n\n<<<END>>>"
    )


def build_explain_prompt(
    term: str,
    context: str = "",
    page_title: str = "",
    page_url: str = "",
    history: list[dict[str, str]] | None = None,
    question: str = "",
) -> str:
    meta_parts = []
    if page_title.strip():
        meta_parts.append(f"- 文章标题：{page_title.strip()}")
    if page_url.strip():
        meta_parts.append(f"- 文章链接：{page_url.strip()}")
    if context.strip():
        meta_parts.append(f"- 所在上下文：\n> {context.strip()[:1200]}")
    meta_block = "\n".join(meta_parts)

    if question.strip():
        max_turn_chars = 3000
        max_total_chars = 12000
        selected_turns: list[str] = []
        total_chars = 0
        for turn in reversed((history or [])[-10:]):
            role = "用户" if turn.get("role") == "user" else "助手"
            content = str(turn.get("content", "")).strip()
            if not content:
                continue
            if len(content) > max_turn_chars:
                content = content[:max_turn_chars] + "\n…（前文较长已截断）"
            entry = f"[{role}]\n{content}"
            if selected_turns and total_chars + len(entry) > max_total_chars:
                break
            selected_turns.append(entry)
            total_chars += len(entry)
        selected_turns.reverse()
        hist_block = "\n\n".join(selected_turns)
        return (
            "IMPORTANT: Do NOT call any tools, do NOT inspect files, do NOT run commands. "
            "Respond directly in clear Simplified Chinese Markdown.\n\n"
            f"你是一位资深的计算机与 AI 技术专家，正在针对用户阅读英文文章时遇到的技术名词「{term}」进行追问解答。\n"
            f"{meta_block}\n\n"
            f"此前的讲解与对话记录：\n{hist_block}\n\n"
            f"用户新的追问：{question.strip()}\n\n"
            "请直接、深入浅出、准确地用中文 Markdown 回答用户的追问，必要时结合代码、公式或对比举例。"
        )

    return (
        "IMPORTANT: Do NOT call any tools, do NOT inspect files, do NOT run commands. "
        "Respond directly in clear Simplified Chinese Markdown.\n\n"
        f"你是一位资深的计算机与 AI 技术专家。用户在阅读英文技术文章时选中了名词/概念：`{term}`，希望你结合上下文讲解其技术要点。\n"
        f"{meta_block}\n\n"
        "请用简洁、清晰、信息密度高的中文 Markdown 输出，按以下结构组织（每部分精炼直击重点）：\n"
        "### 1. 一句话核心定义\n"
        "用通俗且精准的一两句话点明它是什么、解决什么核心痛点。\n\n"
        "### 2. 底层原理 / 工作机制\n"
        "拆解核心流程、关键数据结构、算法思想或系统机制（如有必要可给出简短伪代码/示意）。\n\n"
        "### 3. 在当前文章中的作用\n"
        "结合上面提供的「所在上下文」，说明该术语在这句话/段落里具体扮演什么角色。\n\n"
        "### 4. 关键对比与工程要点\n"
        "点出它与常见相近概念的区别、优势局限或实际工程落地时需要注意的关键点。"
    )


def build_explain_image_prompt(
    image_path: str,
    title: str = "",
    caption: str = "",
    context: str = "",
    page_title: str = "",
    page_url: str = "",
    history: list[dict[str, str]] | None = None,
    question: str = "",
) -> str:
    meta_parts = []
    if page_title.strip():
        meta_parts.append(f"- 文章标题：{page_title.strip()}")
    if page_url.strip():
        meta_parts.append(f"- 文章链接：{page_url.strip()}")
    if title.strip():
        meta_parts.append(f"- 图片名称/标注：{title.strip()[:300]}")
    if caption.strip() and caption.strip() != title.strip():
        meta_parts.append(f"- 图注（Caption）：{caption.strip()[:600]}")
    if context.strip():
        meta_parts.append(f"- 周边上下文：\n> {context.strip()[:1200]}")
    meta_block = "\n".join(meta_parts)

    if question.strip():
        max_turn_chars = 3000
        max_total_chars = 12000
        selected_turns: list[str] = []
        total_chars = 0
        for turn in reversed((history or [])[-10:]):
            role = "用户" if turn.get("role") == "user" else "助手"
            content = str(turn.get("content", "")).strip()
            if not content:
                continue
            if len(content) > max_turn_chars:
                content = content[:max_turn_chars] + "\n…（前文较长已截断）"
            entry = f"[{role}]\n{content}"
            if selected_turns and total_chars + len(entry) > max_total_chars:
                break
            selected_turns.append(entry)
            total_chars += len(entry)
        selected_turns.reverse()
        hist_block = "\n\n".join(selected_turns)
        return (
            f"IMPORTANT: Call ONLY `read_file` on `{image_path}` to inspect the image (do NOT call any other tools, "
            "do NOT inspect other files, do NOT run commands). Respond directly in clear Simplified Chinese Markdown.\n\n"
            "你是一位资深的计算机与 AI 技术专家，正在针对用户阅读技术文章时选中的图片/图表进行追问解答。\n"
            f"- 图片本地路径：`{image_path}`\n"
            f"{meta_block}\n\n"
            f"此前的讲解与对话记录：\n{hist_block}\n\n"
            f"用户新的追问：{question.strip()}\n\n"
            "请先通过 `read_file` 仔细查看该图片中的坐标、文字、曲线、结构或数值，再结合上下文直接、深入浅出、准确地用中文 Markdown 回答用户的追问。"
        )

    return (
        f"IMPORTANT: Call ONLY `read_file` on `{image_path}` to inspect the image (do NOT call any other tools, "
        "do NOT inspect other files, do NOT run commands). Respond directly in clear Simplified Chinese Markdown.\n\n"
        "你是一位资深的计算机与 AI 技术专家。用户在阅读英文技术文章或论文时选中了一张图片/图表，希望你帮他彻底看懂这张图。\n"
        f"- 图片本地路径：`{image_path}`\n"
        f"{meta_block}\n\n"
        "请先调用 `read_file` 仔细观察图片里的每一个细节（坐标轴、单位、图例、关键数字、架构模块、箭头流向、公式等），然后用简洁、清晰、信息密度高的中文 Markdown 按以下结构讲解：\n"
        "### 1. 一句话看懂这张图\n"
        "点明这是一张什么图（如架构图、Benchmark 折线图、数据流图、公式推导等）以及它最核心的结论。\n\n"
        "### 2. 图表元素与核心内容拆解\n"
        "逐项拆解横纵坐标/图例/曲线趋势、或系统模块/连接关系与关键数值对比，确保不遗漏重要信息。\n\n"
        "### 3. 结合文章上下文的意义\n"
        "结合上面提供的周边上下文，说明作者放这张图想论证什么核心观点或技术权衡（Trade-off）。\n\n"
        "### 4. 关键细节与工程启示\n"
        "指出图中容易被忽略的细节、边界条件、拐点原因或实际工程落地启示。"
    )


def spawn_agy_stream(prompt: str, model: str) -> subprocess.Popen[str]:
    agy_bin = find_agy_binary()
    if not agy_bin:
        raise RuntimeError("未找到 `agy` 命令，请确认 Antigravity CLI 已安装并在 PATH 中。")

    os.makedirs(AGY_CWD, exist_ok=True)
    cmd = [
        agy_bin,
        "-p",
        prompt,
        "--model",
        model,
        "--disable-slash-commands",
        "--output-format",
        "stream-json",
        "--print-timeout",
        f"{AGY_TIMEOUT_SECS}s",
    ]
    env = os.environ.copy()
    local_bin = str(Path.home() / ".local" / "bin")
    if local_bin not in env.get("PATH", ""):
        env["PATH"] = f"{local_bin}:{env.get('PATH', '')}"

    return subprocess.Popen(
        cmd,
        cwd=AGY_CWD,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        bufsize=1,
        env=env,
    )


def iter_agy_stream(proc: subprocess.Popen[str], heartbeat_secs: float = 5.0):
    """
    Yield ("delta", text) or ("ping", elapsed_secs) from `agy --output-format stream-json`.
    Drains stdout/stderr in background threads so:
      1. stderr never deadlocks the child process;
      2. periodic heartbeats keep SSE & Chrome MV3 Service Worker alive during long thinking phases.
    """
    assert proc.stdout is not None
    t0 = time.monotonic()
    saw_delta = False
    final_response = ""
    error_msg = ""

    line_queue: queue.Queue[str | None] = queue.Queue()
    stderr_chunks: list[str] = []

    def _read_stdout() -> None:
        assert proc.stdout is not None
        try:
            for raw_line in proc.stdout:
                line_queue.put(raw_line)
        except Exception:
            pass
        finally:
            line_queue.put(None)

    def _read_stderr() -> None:
        if proc.stderr is None:
            return
        total = 0
        try:
            for chunk in iter(lambda: proc.stderr.read(4096), ""):
                if total < 16384:
                    stderr_chunks.append(chunk)
                    total += len(chunk)
        except Exception:
            pass

    t_out = threading.Thread(target=_read_stdout, daemon=True)
    t_err = threading.Thread(target=_read_stderr, daemon=True)
    t_out.start()
    t_err.start()

    last_activity = t0
    while True:
        try:
            raw_line = line_queue.get(timeout=heartbeat_secs)
        except queue.Empty:
            now = time.monotonic()
            last_activity = now
            yield ("ping", round(now - t0, 1))
            continue

        if raw_line is None:
            break

        line = raw_line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            continue

        event = obj.get("event")
        if event == "step_update":
            su = obj.get("step_update") or {}
            if su.get("step_type") == "agent_response":
                delta = su.get("text_delta")
                if delta:
                    saw_delta = True
                    last_activity = time.monotonic()
                    yield ("delta", delta)
            else:
                now = time.monotonic()
                if now - last_activity >= heartbeat_secs:
                    last_activity = now
                    yield ("ping", round(now - t0, 1))
        elif event == "result":
            res = obj.get("result") or {}
            status = res.get("status", "")
            if status and status != "SUCCESS":
                error_msg = res.get("error") or f"agy returned status: {status}"
            final_response = res.get("response") or ""
        elif event == "error":
            error_msg = str(obj.get("error") or obj)

    t_out.join(timeout=2)
    t_err.join(timeout=2)
    stderr_text = "".join(stderr_chunks).strip()

    try:
        rc = proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        terminate_proc(proc)
        rc = -1

    if error_msg:
        raise RuntimeError(error_msg)
    if rc != 0 and not saw_delta and not final_response:
        raise RuntimeError(stderr_text or f"agy exited with code {rc}")
    if not saw_delta and final_response:
        yield ("delta", final_response)
    elif not saw_delta and not final_response:
        raise RuntimeError(stderr_text or "模型未返回任何内容，请重试。")


def terminate_proc(proc: subprocess.Popen[str] | None) -> None:
    if proc is None or proc.poll() is not None:
        return
    try:
        proc.terminate()
        proc.wait(timeout=3)
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass


class StreamItemParser:
    """Incrementally parses <<<ITEM:id>>> ... <<<ITEM:next>>> ... <<<END>>> blocks."""

    def __init__(self) -> None:
        self.buffer = ""
        self.current_id: str | None = None
        self.emitted_ids: set[str] = set()

    def feed(self, chunk: str) -> list[tuple[str, str]]:
        self.buffer += chunk
        results: list[tuple[str, str]] = []

        while True:
            if self.current_id is None:
                m = ITEM_MARKER_RE.search(self.buffer)
                if not m:
                    # Keep tail in case a marker is split across chunks
                    if len(self.buffer) > 64:
                        self.buffer = self.buffer[-64:]
                    break
                self.current_id = m.group(1).strip()
                self.buffer = self.buffer[m.end():]
            else:
                next_item = ITEM_MARKER_RE.search(self.buffer)
                end_idx = self.buffer.find(END_MARKER)

                split_pos = -1
                next_id: str | None = None
                next_start = -1

                if next_item and (end_idx == -1 or next_item.start() < end_idx):
                    split_pos = next_item.start()
                    next_id = next_item.group(1).strip()
                    next_start = next_item.end()
                elif end_idx != -1:
                    split_pos = end_idx
                    next_id = None
                    next_start = end_idx + len(END_MARKER)

                if split_pos == -1:
                    break

                content = self.buffer[:split_pos].strip()
                if self.current_id not in self.emitted_ids:
                    self.emitted_ids.add(self.current_id)
                    results.append((self.current_id, content))
                self.current_id = next_id
                self.buffer = self.buffer[next_start:]

        return results

    def flush(self) -> list[tuple[str, str]]:
        results: list[tuple[str, str]] = []
        if self.current_id is not None and self.current_id not in self.emitted_ids:
            content = self.buffer.replace(END_MARKER, "").strip()
            if content:
                self.emitted_ids.add(self.current_id)
                results.append((self.current_id, content))
        self.current_id = None
        self.buffer = ""
        return results


class BridgeHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt: str, *args: Any) -> None:
        ts = time.strftime("%H:%M:%S")
        sys.stderr.write(f"[{ts}] {self.address_string()} - {fmt % args}\n")
        sys.stderr.flush()

    def _cors_headers(self) -> None:
        origin = self.headers.get("Origin", "")
        if origin.startswith("chrome-extension://") or origin.startswith("http://127.0.0.1") or origin.startswith("http://localhost"):
            self.send_header("Access-Control-Allow-Origin", origin)
        else:
            self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")

    def _send_json(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self._cors_headers()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
        self.wfile.flush()

    def _start_sse(self) -> None:
        self.send_response(HTTPStatus.OK)
        self._cors_headers()
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.flush()

    def _send_sse_event(self, event: str, data: dict[str, Any]) -> None:
        msg = f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"
        self.wfile.write(msg.encode("utf-8"))
        self.wfile.flush()

    def _read_json_body(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0 or length > 18 * 1024 * 1024:
            raise ValueError("Invalid request body size")
        raw = self.rfile.read(length)
        data = json.loads(raw.decode("utf-8"))
        if not isinstance(data, dict):
            raise ValueError("JSON body must be an object")
        return data

    def do_OPTIONS(self) -> None:
        self.send_response(HTTPStatus.NO_CONTENT)
        self._cors_headers()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self) -> None:
        if self.path == "/health":
            agy_bin = find_agy_binary()
            self._send_json(
                HTTPStatus.OK,
                {
                    "ok": bool(agy_bin),
                    "agy_path": agy_bin,
                    "models": sorted(ALLOWED_MODELS),
                    "default_translate_model": DEFAULT_TRANSLATE_MODEL,
                    "default_explain_model": DEFAULT_EXPLAIN_MODEL,
                    "cache_size": len(TRANSLATION_CACHE),
                    "version": "1.0.0",
                },
            )
            return
        self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})

    def do_POST(self) -> None:
        if self.path == "/api/translate-stream":
            self._handle_translate_stream()
        elif self.path == "/api/translate":
            self._handle_translate_json()
        elif self.path == "/api/explain":
            self._handle_explain_stream()
        elif self.path == "/api/explain-image":
            self._handle_explain_image_stream()
        else:
            self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})

    def _validate_model(self, raw_model: Any, default_model: str) -> str:
        model = str(raw_model or default_model).strip()
        if model not in ALLOWED_MODELS:
            return default_model
        return model

    def _handle_translate_stream(self) -> None:
        try:
            body = self._read_json_body()
        except Exception as e:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(e)})
            return

        items = body.get("items")
        if not isinstance(items, list) or not items:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "`items` must be a non-empty list"})
            return

        model = self._validate_model(body.get("model"), DEFAULT_TRANSLATE_MODEL)
        page_title = str(body.get("pageTitle") or "")

        self._start_sse()
        t0 = time.monotonic()

        uncached: list[dict[str, str]] = []
        id_to_src: dict[str, str] = {}
        emitted_count = 0

        try:
            for item in items:
                item_id = str(item.get("id", "")).strip()
                text = str(item.get("text", "")).strip()
                if not item_id or not text:
                    continue
                id_to_src[item_id] = text
                cached = TRANSLATION_CACHE.get((model, text))
                if cached is not None:
                    self._send_sse_event("item", {"id": item_id, "text": cached, "cached": True})
                    emitted_count += 1
                else:
                    uncached.append({"id": item_id, "text": text})

            if uncached:
                prompt = build_translate_prompt(uncached, page_title=page_title)
                proc: subprocess.Popen[str] | None = None
                parser = StreamItemParser()
                raw_accum = []

                with AGY_SEMAPHORE:
                    try:
                        proc = spawn_agy_stream(prompt, model)
                        for ev_type, payload in iter_agy_stream(proc):
                            if ev_type == "ping":
                                self._send_sse_event("ping", {"elapsed": payload})
                                continue
                            delta = str(payload)
                            raw_accum.append(delta)
                            for parsed_id, translated in parser.feed(delta):
                                if parsed_id in id_to_src and translated:
                                    TRANSLATION_CACHE.set((model, id_to_src[parsed_id]), translated)
                                self._send_sse_event("item", {"id": parsed_id, "text": translated, "cached": False})
                                emitted_count += 1

                        for parsed_id, translated in parser.flush():
                            if parsed_id in id_to_src and translated:
                                TRANSLATION_CACHE.set((model, id_to_src[parsed_id]), translated)
                            self._send_sse_event("item", {"id": parsed_id, "text": translated, "cached": False})
                            emitted_count += 1

                        # Fallback if single item and model omitted marker
                        if len(uncached) == 1 and uncached[0]["id"] not in parser.emitted_ids:
                            fallback_text = "".join(raw_accum).replace(END_MARKER, "").strip()
                            if fallback_text:
                                pid = uncached[0]["id"]
                                TRANSLATION_CACHE.set((model, id_to_src[pid]), fallback_text)
                                self._send_sse_event("item", {"id": pid, "text": fallback_text, "cached": False})
                                emitted_count += 1
                    finally:
                        terminate_proc(proc)

            self._send_sse_event(
                "done",
                {"translated": emitted_count, "duration": round(time.monotonic() - t0, 2), "model": model},
            )
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass
        except Exception as e:
            try:
                self._send_sse_event("error", {"error": str(e)})
            except Exception:
                pass

    def _handle_translate_json(self) -> None:
        try:
            body = self._read_json_body()
        except Exception as e:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(e)})
            return

        items = body.get("items")
        if not isinstance(items, list) or not items:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "`items` must be a non-empty list"})
            return

        model = self._validate_model(body.get("model"), DEFAULT_TRANSLATE_MODEL)
        page_title = str(body.get("pageTitle") or "")
        t0 = time.monotonic()

        translations: dict[str, str] = {}
        uncached: list[dict[str, str]] = []
        id_to_src: dict[str, str] = {}

        for item in items:
            item_id = str(item.get("id", "")).strip()
            text = str(item.get("text", "")).strip()
            if not item_id or not text:
                continue
            id_to_src[item_id] = text
            cached = TRANSLATION_CACHE.get((model, text))
            if cached is not None:
                translations[item_id] = cached
            else:
                uncached.append({"id": item_id, "text": text})

        if uncached:
            prompt = build_translate_prompt(uncached, page_title=page_title)
            proc: subprocess.Popen[str] | None = None
            parser = StreamItemParser()
            raw_accum = []
            try:
                with AGY_SEMAPHORE:
                    proc = spawn_agy_stream(prompt, model)
                    for ev_type, payload in iter_agy_stream(proc):
                        if ev_type != "delta":
                            continue
                        delta = str(payload)
                        raw_accum.append(delta)
                        for pid, text in parser.feed(delta):
                            translations[pid] = text
                            if pid in id_to_src and text:
                                TRANSLATION_CACHE.set((model, id_to_src[pid]), text)
                    for pid, text in parser.flush():
                        translations[pid] = text
                        if pid in id_to_src and text:
                            TRANSLATION_CACHE.set((model, id_to_src[pid]), text)
                    if len(uncached) == 1 and uncached[0]["id"] not in translations:
                        fallback_text = "".join(raw_accum).replace(END_MARKER, "").strip()
                        if fallback_text:
                            pid = uncached[0]["id"]
                            translations[pid] = fallback_text
                            TRANSLATION_CACHE.set((model, id_to_src[pid]), fallback_text)
            except Exception as e:
                self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": str(e)})
                return
            finally:
                terminate_proc(proc)

        self._send_json(
            HTTPStatus.OK,
            {
                "translations": translations,
                "model": model,
                "duration": round(time.monotonic() - t0, 2),
            },
        )

    def _handle_explain_stream(self) -> None:
        try:
            body = self._read_json_body()
        except Exception as e:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(e)})
            return

        term = str(body.get("term") or "").strip()
        if not term:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "`term` is required"})
            return

        context = str(body.get("context") or "")
        page_title = str(body.get("pageTitle") or "")
        page_url = str(body.get("pageUrl") or "")
        history = body.get("history") if isinstance(body.get("history"), list) else []
        question = str(body.get("question") or "")
        model = self._validate_model(body.get("model"), DEFAULT_EXPLAIN_MODEL)

        prompt = build_explain_prompt(
            term=term,
            context=context,
            page_title=page_title,
            page_url=page_url,
            history=history,
            question=question,
        )

        self._start_sse()
        t0 = time.monotonic()
        proc: subprocess.Popen[str] | None = None
        chunks: list[str] = []

        try:
            self._send_sse_event("meta", {"term": term, "model": model})
            with AGY_SEMAPHORE:
                proc = spawn_agy_stream(prompt, model)
                for ev_type, payload in iter_agy_stream(proc):
                    if ev_type == "ping":
                        self._send_sse_event("ping", {"elapsed": payload})
                        continue
                    delta = str(payload)
                    chunks.append(delta)
                    self._send_sse_event("delta", {"text": delta})
            duration = round(time.monotonic() - t0, 2)
            self._send_sse_event(
                "done",
                {
                    "fullText": "".join(chunks),
                    "model": model,
                    "duration": duration,
                },
            )
            self.log_message("explain done term=%r model=%s turns=%d chars=%d duration=%.2fs", term, model, len(history), len("".join(chunks)), duration)
        except (BrokenPipeError, ConnectionResetError, OSError):
            self.log_message("explain client disconnected term=%r elapsed=%.2fs", term, time.monotonic() - t0)
        except Exception as e:
            self.log_message("explain error term=%r err=%s", term, e)
            try:
                self._send_sse_event("error", {"error": str(e)})
            except Exception:
                pass
        finally:
            terminate_proc(proc)

    def _handle_explain_image_stream(self) -> None:
        try:
            body = self._read_json_body()
        except Exception as e:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(e)})
            return

        image_id_in = str(body.get("imageId") or "").strip()
        image_data_url = str(body.get("imageDataUrl") or "").strip()
        image_url = str(body.get("imageUrl") or "").strip()
        fallback_data_url = str(body.get("fallbackImageDataUrl") or "").strip()
        title = str(body.get("title") or "").strip()
        caption = str(body.get("caption") or "").strip()
        context = str(body.get("context") or "")
        page_title = str(body.get("pageTitle") or "")
        page_url = str(body.get("pageUrl") or "")
        history = body.get("history") if isinstance(body.get("history"), list) else []
        question = str(body.get("question") or "")
        model = self._validate_model(body.get("model"), DEFAULT_EXPLAIN_MODEL)

        try:
            image_id, image_path = resolve_or_store_image(
                image_id=image_id_in,
                image_data_url=image_data_url,
                image_url=image_url,
                fallback_data_url=fallback_data_url,
                page_url=page_url,
            )
        except Exception as e:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(e)})
            return

        prompt = build_explain_image_prompt(
            image_path=image_path,
            title=title,
            caption=caption,
            context=context,
            page_title=page_title,
            page_url=page_url,
            history=history,
            question=question,
        )

        self._start_sse()
        t0 = time.monotonic()
        proc: subprocess.Popen[str] | None = None
        chunks: list[str] = []

        try:
            self._send_sse_event("meta", {"term": title or "图片解析", "model": model, "imageId": image_id})
            with AGY_SEMAPHORE:
                proc = spawn_agy_stream(prompt, model)
                for ev_type, payload in iter_agy_stream(proc):
                    if ev_type == "ping":
                        self._send_sse_event("ping", {"elapsed": payload})
                        continue
                    delta = str(payload)
                    chunks.append(delta)
                    self._send_sse_event("delta", {"text": delta})
            duration = round(time.monotonic() - t0, 2)
            self._send_sse_event(
                "done",
                {
                    "fullText": "".join(chunks),
                    "model": model,
                    "imageId": image_id,
                    "duration": duration,
                },
            )
            self.log_message(
                "explain-image done imageId=%s model=%s turns=%d chars=%d duration=%.2fs",
                image_id,
                model,
                len(history),
                len("".join(chunks)),
                duration,
            )
        except (BrokenPipeError, ConnectionResetError, OSError):
            self.log_message("explain-image client disconnected imageId=%s elapsed=%.2fs", image_id, time.monotonic() - t0)
        except Exception as e:
            self.log_message("explain-image error imageId=%s err=%s", image_id, e)
            try:
                self._send_sse_event("error", {"error": str(e)})
            except Exception:
                pass
        finally:
            terminate_proc(proc)


class ReusableThreadingHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True


def main() -> None:
    os.makedirs(AGY_CWD, exist_ok=True)
    agy_bin = find_agy_binary()
    print(f"[Neon Reader Bridge] Listening on http://{HOST}:{PORT}", flush=True)
    print(f"[Neon Reader Bridge] agy binary: {agy_bin or 'NOT FOUND'}", flush=True)

    server = ReusableThreadingHTTPServer((HOST, PORT), BridgeHandler)

    def _shutdown(signum: int, _frame: Any) -> None:
        print(f"\n[Neon Reader Bridge] Received signal {signum}, shutting down...", flush=True)
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGINT, _shutdown)
    signal.signal(signal.SIGTERM, _shutdown)

    try:
        server.serve_forever()
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
