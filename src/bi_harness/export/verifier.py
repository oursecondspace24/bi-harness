"""Headless Chrome (CDP) end-to-end smoke verifier for exported BI Harness offline HTML reports."""

from __future__ import annotations

import asyncio
import functools
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from bi_harness.core.errors import HarnessError

DEFAULT_CHROME_CANDIDATES = (
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
)


def _find_chrome_binary(explicit: str | None = None) -> str:
    candidates = [explicit, os.environ.get("CHROME_BIN"), *DEFAULT_CHROME_CANDIDATES]
    for c in candidates:
        if c and Path(c).exists():
            return str(c)
    for name in ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser"):
        found = shutil.which(name)
        if found:
            return found
    raise HarnessError(
        "Headless Chrome binary not found for `--verify-browser`. "
        "Install Google Chrome or set `CHROME_BIN=/path/to/chrome`."
    )


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


class _QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        return


def _start_static_server(directory: Path) -> tuple[ThreadingHTTPServer, int]:
    handler = functools.partial(_QuietHandler, directory=str(directory))
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    port = int(server.server_address[1])
    t = threading.Thread(target=server.serve_forever, daemon=True)
    t.start()
    return server, port


def _wait_cdp_ws_url(cdp_port: int, timeout: float = 12.0) -> str:
    deadline = time.monotonic() + timeout
    last_err = ""
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{cdp_port}/json/list", timeout=1.5) as resp:
                targets = json.loads(resp.read().decode("utf-8"))
                for t in targets:
                    if t.get("type") == "page" and t.get("webSocketDebuggerUrl"):
                        return str(t["webSocketDebuggerUrl"])
        except Exception as exc:
            last_err = str(exc)
        time.sleep(0.2)
    raise HarnessError(f"Headless Chrome CDP endpoint did not become ready on port {cdp_port}: {last_err}")


async def _cdp_smoke_session(
    ws_url: str,
    target_url: str,
    *,
    mode: str,
    timeout_sec: float,
) -> dict[str, Any]:
    try:
        import websockets
    except ImportError as exc:
        raise HarnessError("`websockets` package is required for `--verify-browser`.") from exc

    console_errors: list[str] = []
    page_exceptions: list[str] = []
    pending: dict[int, asyncio.Future[dict[str, Any]]] = {}
    next_id = 1

    async with websockets.connect(ws_url, max_size=None) as ws:
        async def _reader() -> None:
            async for raw in ws:
                msg = json.loads(raw)
                if "id" in msg:
                    fut = pending.pop(int(msg["id"]), None)
                    if fut and not fut.done():
                        fut.set_result(msg)
                    continue
                method = msg.get("method")
                params = msg.get("params") or {}
                if method == "Runtime.exceptionThrown":
                    details = params.get("exceptionDetails") or {}
                    text = details.get("text") or ""
                    exc_obj = details.get("exception") or {}
                    desc = exc_obj.get("description") or exc_obj.get("value") or ""
                    page_exceptions.append(f"{text}: {desc}".strip(": "))
                elif method == "Runtime.consoleAPICalled":
                    if params.get("type") == "error":
                        args = params.get("args") or []
                        parts = [str(a.get("value") or a.get("description") or "") for a in args]
                        console_errors.append(" ".join(p for p in parts if p))
                elif method == "Console.messageAdded":
                    m = params.get("message") or {}
                    if m.get("level") == "error":
                        console_errors.append(str(m.get("text") or "console error"))

        reader_task = asyncio.create_task(_reader())

        async def send(method: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
            nonlocal next_id
            cid = next_id
            next_id += 1
            fut: asyncio.Future[dict[str, Any]] = asyncio.get_running_loop().create_future()
            pending[cid] = fut
            await ws.send(json.dumps({"id": cid, "method": method, "params": params or {}}))
            # A cold browser can spend longer than a normal CDP command starting
            # the network service before the first local request even arrives.
            timeout = timeout_sec if method == "Page.navigate" else 15.0
            try:
                res = await asyncio.wait_for(fut, timeout=timeout)
            except TimeoutError as exc:
                pending.pop(cid, None)
                raise HarnessError(f"Timed out waiting for Chrome {method} ({timeout}s)") from exc
            if "error" in res:
                raise HarnessError(f"CDP {method} failed: {res['error']}")
            return res.get("result") or {}

        async def eval_js(expr: str) -> Any:
            res = await send(
                "Runtime.evaluate",
                {"expression": expr, "returnByValue": True, "awaitPromise": True},
            )
            if res.get("exceptionDetails"):
                raise HarnessError(f"JS evaluation error: {res['exceptionDetails']}")
            return (res.get("result") or {}).get("value")

        try:
            await send("Page.enable")
            await send("Runtime.enable")
            await send("Console.enable")
            await send("Page.navigate", {"url": target_url})

            # Wait for DOM & (in wasm mode) DuckDB-WASM readiness
            deadline = time.monotonic() + timeout_sec
            wasm_ready = mode != "wasm"
            dom_ready = False
            banner_text = ""

            while time.monotonic() < deadline:
                state = await eval_js(
                    """(() => {
                        const hero = document.querySelector('.bih-hero-card');
                        const sections = document.querySelectorAll('.bih-section-card').length;
                        const text = document.body ? document.body.innerText : '';
                        const engineReadyAttr = Boolean(document.querySelector('[data-engine-ready="true"]'));
                        return {
                            hasHero: Boolean(hero),
                            sections,
                            wasmReady: engineReadyAttr || text.includes('DuckDB-WASM 离线引擎就绪'),
                            wasmFallback: text.includes('WASM 降级') || text.includes('当前为静态快照展示'),
                            bannerLine: engineReadyAttr
                                ? 'data-engine-ready=true'
                                : (text.split('\\n').find(l => l.includes('DuckDB-WASM') || l.includes('Snapshot') || l.includes('静态快照')) || '').trim()
                        };
                    })()"""
                )
                if state and state.get("hasHero"):
                    dom_ready = True
                    banner_text = str(state.get("bannerLine") or "")
                    if mode != "wasm":
                        wasm_ready = True
                        break
                    if state.get("wasmFallback"):
                        raise HarnessError(f"Exported WASM report degraded to fallback mode: {banner_text}")
                    if state.get("wasmReady"):
                        wasm_ready = True
                        break
                await asyncio.sleep(0.3)

            if not dom_ready:
                raise HarnessError("Timed out waiting for exported BI report hero DOM to render.")
            if mode == "wasm" and not wasm_ready:
                raise HarnessError(
                    f"Timed out waiting for DuckDB-WASM engine ready state ({timeout_sec}s). Banner: {banner_text}"
                )

            # Small settle pause for ECharts canvas paints
            await asyncio.sleep(0.4)

            async def inspect_dom() -> dict[str, Any]:
                return await eval_js(
                    """(() => {
                        const badTokens = [];
                        const checkNodes = document.querySelectorAll('.kpi-value, .bih-kpi-val, .bih-flow-val, td, .bih-widget-shell');
                        for (const el of checkNodes) {
                            const txt = (el.textContent || '').trim();
                            if (!txt) continue;
                            if (txt.includes('查询异常')) {
                                badTokens.push({ tag: el.className || el.tagName, text: txt.slice(0, 120) });
                            } else if (el.matches('.kpi-value, .bih-kpi-val, .bih-flow-val, td') && (/\\bNaN\\b/.test(txt) || /\\bundefined\\b/.test(txt) || /\\bInfinity\\b/.test(txt))) {
                                badTokens.push({ tag: el.className || el.tagName, text: txt.slice(0, 120) });
                            }
                        }
                        return {
                            sections: document.querySelectorAll('.bih-section-card').length,
                            widgets: document.querySelectorAll('.bih-widget-shell').length,
                            kpiValues: document.querySelectorAll('.kpi-value, .bih-kpi-val').length,
                            tables: document.querySelectorAll('table').length,
                            canvases: document.querySelectorAll('canvas').length,
                            selectControls: document.querySelectorAll('.bih-filter-select').length,
                            badTokens: badTokens.slice(0, 15)
                        };
                    })()"""
                )

            initial_audit = await inspect_dom()
            interactions: list[dict[str, Any]] = []

            # Trigger up to 2 interactive filter changes in WASM mode and assert clean recomputation
            if mode == "wasm":
                for step_idx in range(2):
                    acted = await eval_js(
                        f"""(async () => {{
                            const step = {step_idx};
                            if (step === 0) {{
                                const segBtn = document.querySelector('.bih-sec-ctl .bih-seg button:not(.on):not([disabled])')
                                    || document.querySelector('.bih-filter-bar .bih-seg button:not(.on):not([disabled])');
                                if (segBtn) {{
                                    const label = (segBtn.textContent || '').trim();
                                    segBtn.click();
                                    return {{ kind: 'segment_button', label }};
                                }}
                            }}
                            // Studio 3.1 renders a button + portalled listbox. Wait for React
                            // to commit between opening the popup and choosing a new option.
                            const buttons = document.querySelectorAll('button.bih-filter-select:not(:disabled)');
                            for (const button of buttons) {{
                                button.click();
                                await new Promise(requestAnimationFrame);
                                const list = document.getElementById(button.getAttribute('aria-controls'));
                                if (!list) throw Error('Dropdown did not expose its listbox');
                                const option = list.querySelector('[role="option"][aria-selected="false"]:not(:disabled)');
                                if (option) {{
                                    const label = option.textContent;
                                    const value = option.dataset.value;
                                    option.click();
                                    await new Promise(requestAnimationFrame);
                                    if (button.getAttribute('aria-expanded') === 'true') throw Error('Dropdown stayed open');
                                    return {{ kind: 'select_dropdown', label, value }};
                                }}
                                button.click();
                            }}
                            // Older, already exported reports still use native select elements.
                            const selects = Array.from(document.querySelectorAll('select.bih-filter-select:not([disabled])'));
                            for (const sel of selects) {{
                                if (sel.options.length > 1) {{
                                    const nextIdx = (sel.selectedIndex + 1) % sel.options.length;
                                    const opt = sel.options[nextIdx];
                                    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
                                    setter.call(sel, opt.value);
                                    sel.dispatchEvent(new Event('change', {{ bubbles: true }}));
                                    return {{ kind: 'select_dropdown', label: opt.textContent, value: opt.value }};
                                }}
                            }}
                            const pill = document.querySelector('.bih-filter-pill:not(.active):not([disabled])');
                            if (pill) {{
                                const label = (pill.textContent || '').trim();
                                pill.click();
                                return {{ kind: 'filter_pill', label }};
                            }}
                            return null;
                        }})()"""
                    )
                    if not acted:
                        break
                    # Wait for any incremental widget loading indicators to clear
                    wait_end = time.monotonic() + 8.0
                    while time.monotonic() < wait_end:
                        loading_cnt = await eval_js(
                            "document.querySelectorAll('[data-bih-loading=\"true\"]').length"
                        )
                        if int(loading_cnt or 0) == 0:
                            break
                        await asyncio.sleep(0.15)
                    await asyncio.sleep(0.35)
                    post_audit = await inspect_dom()
                    interactions.append({**acted, "bad_tokens_after": post_audit.get("badTokens", [])})

            final_audit = await inspect_dom()
            return {
                "passed": (
                    len(console_errors) == 0
                    and len(page_exceptions) == 0
                    and len(initial_audit.get("badTokens") or []) == 0
                    and len(final_audit.get("badTokens") or []) == 0
                    and not any(event["bad_tokens_after"] for event in interactions)
                ),
                "mode": mode,
                "wasm_ready": wasm_ready,
                "banner": banner_text,
                "dom_counts": {
                    "sections": final_audit.get("sections", 0),
                    "widgets": final_audit.get("widgets", 0),
                    "kpi_values": final_audit.get("kpiValues", 0),
                    "tables": final_audit.get("tables", 0),
                    "canvases": final_audit.get("canvases", 0),
                    "select_controls": final_audit.get("selectControls", 0),
                },
                "interactions": interactions,
                "console_errors": console_errors,
                "page_exceptions": page_exceptions,
                "bad_dom_tokens": final_audit.get("badTokens", []),
            }
        finally:
            reader_task.cancel()
            try:
                await reader_task
            except BaseException:
                pass


def verify_exported_html_in_browser(
    html_path: Path,
    *,
    mode: str = "wasm",
    timeout_sec: float = 45.0,
    chrome_bin: str | None = None,
) -> dict[str, Any]:
    """Launch ephemeral HTTP + Headless Chrome to verify zero runtime/DOM errors & filter interactivity."""
    resolved = html_path.resolve()
    if not resolved.exists():
        raise HarnessError(f"Exported HTML file not found for browser verification: {resolved}")

    chrome = _find_chrome_binary(chrome_bin)
    server, http_port = _start_static_server(resolved.parent)
    cdp_port = _free_port()
    user_data_dir = tempfile.mkdtemp(prefix="bih_chrome_verify_")
    proc: subprocess.Popen[bytes] | None = None

    try:
        proc = subprocess.Popen(
            [
                chrome,
                "--headless=new",
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-gpu",
                "--disable-extensions",
                "--disable-background-networking",
                # Keep the temporary test profile independent of the macOS user's
                # login session, including when the desktop is locked.
                *(["--use-mock-keychain"] if sys.platform == "darwin" else []),
                "--window-size=1440,900",
                f"--remote-debugging-port={cdp_port}",
                f"--user-data-dir={user_data_dir}",
                "about:blank",
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        ws_url = _wait_cdp_ws_url(cdp_port, timeout=12.0)
        url = f"http://127.0.0.1:{http_port}/{urllib.parse.quote(resolved.name)}"
        report = asyncio.run(_cdp_smoke_session(ws_url, url, mode=mode, timeout_sec=timeout_sec))
        if not report["passed"]:
            raise HarnessError(
                "Browser smoke verification failed: "
                f"console_errors={len(report['console_errors'])}, "
                f"page_exceptions={len(report['page_exceptions'])}, "
                f"bad_dom_tokens={len(report['bad_dom_tokens'])}.",
                details=report,
            )
        return report
    finally:
        if proc is not None:
            try:
                proc.terminate()
                proc.wait(timeout=5)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass
        try:
            server.shutdown()
            server.server_close()
        except Exception:
            pass
        shutil.rmtree(user_data_dir, ignore_errors=True)
