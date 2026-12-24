#!/usr/bin/env python3
"""
Neon Reader Local Bridge Server
Exposes a localhost-only HTTP/SSE API backed by the local Antigravity CLI (`agy`)
using Gemini 4 Neon models, with zero third-party Python dependencies.
"""

from __future__ import annotations

import collections
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

HOST = os.environ.get("NEON_BRIDGE_HOST", "127.0.0.1")
PORT = int(os.environ.get("NEON_BRIDGE_PORT", "18765"))
MAX_CONCURRENT_AGY = int(os.environ.get("NEON_BRIDGE_CONCURRENCY", "4"))
AGY_TIMEOUT_SECS = int(os.environ.get("NEON_BRIDGE_TIMEOUT", "180"))
AGY_CWD = os.environ.get("NEON_BRIDGE_AGY_CWD", "/tmp/neon-reader-agy-cwd")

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
        hist_lines = []
        for turn in (history or [])[-8:]:
            role = "用户" if turn.get("role") == "user" else "助手"
            content = str(turn.get("content", "")).strip()
            if content:
                hist_lines.append(f"[{role}]\n{content}")
        hist_block = "\n\n".join(hist_lines)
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


def iter_agy_deltas(proc: subprocess.Popen[str]):
    """Yield text deltas from `agy --output-format stream-json` stdout."""
    assert proc.stdout is not None
    saw_delta = False
    final_response = ""
    error_msg = ""

    for raw_line in proc.stdout:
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
                    yield delta
        elif event == "result":
            res = obj.get("result") or {}
            status = res.get("status", "")
            if status and status != "SUCCESS":
                error_msg = res.get("error") or f"agy returned status: {status}"
            final_response = res.get("response") or ""
        elif event == "error":
            error_msg = str(obj.get("error") or obj)

    stderr_text = ""
    if proc.stderr is not None:
        try:
            stderr_text = proc.stderr.read().strip()
        except Exception:
            stderr_text = ""

    rc = proc.wait()
    if error_msg:
        raise RuntimeError(error_msg)
    if rc != 0 and not saw_delta and not final_response:
        raise RuntimeError(stderr_text or f"agy exited with code {rc}")
    if not saw_delta and final_response:
        yield final_response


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
        if length <= 0 or length > 2 * 1024 * 1024:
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
                        for delta in iter_agy_deltas(proc):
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
        except (BrokenPipeError, ConnectionResetError):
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
                    for delta in iter_agy_deltas(proc):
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
                for delta in iter_agy_deltas(proc):
                    chunks.append(delta)
                    self._send_sse_event("delta", {"text": delta})
            self._send_sse_event(
                "done",
                {
                    "fullText": "".join(chunks),
                    "model": model,
                    "duration": round(time.monotonic() - t0, 2),
                },
            )
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as e:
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
