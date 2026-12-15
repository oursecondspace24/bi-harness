"""Opt-in Studio test with an isolated Chrome profile, synthetic CSVs and a deterministic model."""

import asyncio
import base64
import json
import os
import subprocess
import threading
import time

import pytest
import uvicorn

from bi_harness.agent import llm_config, runner
from bi_harness.assets.manager import AssetManager
from bi_harness.core.global_config import save_global_settings
from bi_harness.export.verifier import _find_chrome_binary, _free_port, _wait_cdp_ws_url
from bi_harness.server.app import create_app


class StudioBrowser:
    def __init__(self, socket):
        self.socket = socket
        self.seq = 0

    def call(self, method, **params):
        self.seq += 1
        self.socket.send(json.dumps(dict(id=self.seq, method=method, params=params)))
        while True:
            message = json.loads(self.socket.recv(timeout=15))
            if message.get("id") == self.seq:
                assert "error" not in message, message
                return message["result"]

    def js(self, expression):
        result = self.call("Runtime.evaluate", expression=expression, returnByValue=True, awaitPromise=True)
        assert "exceptionDetails" not in result, result
        return result["result"].get("value")

    def wait(self, expression):
        until = time.monotonic() + 12
        while time.monotonic() < until:
            if value := self.js(expression):
                return value
            time.sleep(0.05)
        pytest.fail(f"Timed out: {expression}\n{self.js('document.body.innerText.slice(-1500)')}")

    def click(self, target, hold=0):
        point = self.wait(
            """(() => {
          const el = ("""
            + target
            + """); if(!el || el.disabled) return;
          el.scrollIntoView({block:'center'});
          const b = el.getBoundingClientRect();
          const x = b.x + b.width/2, y = b.y + b.height/2;
          if(el.contains(document.elementFromPoint(x,y)))return {x,y};
        })()"""
        )
        for kind in ("mousePressed", "mouseReleased"):
            self.call("Input.dispatchMouseEvent", type=kind, button="left", clickCount=1, **point)
            if hold and kind == "mousePressed":
                time.sleep(hold)

    def button(self, title):
        self.click(f"[...document.querySelectorAll('button')].find(b=>b.innerText.trim()==='{title}')")


@pytest.mark.skipif(os.environ.get("BIH_TEST_BROWSER") != "1", reason="Requires local Chrome and a built Studio")
def test_two_table_agent_preview_patch_preview(isolated_workspace, tmp_path, monkeypatch):
    from websockets.sync.client import connect

    ws = isolated_workspace
    root = tmp_path / "synthetic"
    root.mkdir()
    p = ws.open_folder(root, initialize=True)
    for source, number in [("actual", 1234), ("goal", 1357)]:
        (root / f"{source}.csv").write_text(f"region,sales\nEast,{number}\n")
    llm_config.save_provider(
        {
            "name": "Offline test",
            "protocol": "openai",
            "model": "mock",
            "api_key": "synthetic",
            "base_url": "http://127.0.0.1:1/v1",
        }
    )
    save_global_settings({"default_permission_mode": "full"})
    trusted = threading.Event()
    turns = []
    screenshots = []
    widgets = [
        {"id": "parent", "type": "card", "title": "Sales", "style": {"background": "#008800", "padding": 16}},
        {
            "id": "custom",
            "type": "html",
            "parent_id": "parent",
            "title": "Demo",
            "height": 145,
            "html": '<div id="box" style="height:130px">Demo</div><script>document.getElementById("box").style.background="#e90ed7"</script>',
        },
    ]
    for source in ("actual", "goal"):
        widgets.append(
            {
                "id": source,
                "type": "data_table",
                "parent_id": "parent",
                "title": source,
                "query": {"view": source, "columns": ["region", "sales"]},
            }
        )
    calls = [
        [("data_ingest", {"source": source + ".csv", "table_name": source}) for source in ("actual", "goal")]
        + [
            ("dashboard_draft", {"title": "Two tables", "datasets": ["actual", "goal"], "widgets": widgets}),
            ("preview_click", {"widget_id": "custom"}),
        ],
        [("preview_screenshot", {"widget_id": "parent"})],
        [
            (
                "widget_patch",
                {
                    "widget_id": "parent",
                    "patch": {"title": "Changed", "style": {"background": "#880000", "padding": 16}},
                },
            ),
            ("preview_screenshot", {"widget_id": "parent"}),
        ],
    ]

    async def respond(_client, _url, _headers, payload):
        index = len(turns)
        last = payload["messages"][-1]["content"]
        turns.append(last if isinstance(last, str) else "image")
        if index == 1:
            # Give the test user the opportunity to confirm the HTML trust prompt.
            if not await asyncio.to_thread(trusted.wait, 18):
                raise RuntimeError("No trust decision")
        if index and isinstance(last, list):
            screenshots.append(base64.b64decode(last[-1]["image_url"]["url"].split(",")[1]))
        if index >= len(calls):
            yield {"kind": "text_delta", "delta": "Preview complete"}
            yield {"kind": "step_complete", "content": "Preview complete", "tool_calls": []}
        else:
            yield {
                "kind": "step_complete",
                "content": "",
                "tool_calls": [
                    {
                        "type": "function",
                        "id": f"{index}-{i}",
                        "function": {"name": name, "arguments": json.dumps(args)},
                    }
                    for i, (name, args) in enumerate(calls[index])
                ],
            }

    monkeypatch.setattr(runner, "_stream_openai_step", respond)
    app = create_app(ws, initial_folder=str(root), auth_token="")
    port = _free_port()
    server = uvicorn.Server(
        uvicorn.Config(app, host="127.0.0.1", port=port, log_level="error", timeout_graceful_shutdown=1)
    )
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    proc = None
    try:
        until = time.monotonic() + 4
        while not server.started and time.monotonic() < until:
            time.sleep(0.02)
        assert server.started
        cdp = _free_port()
        proc = subprocess.Popen(
            [
                _find_chrome_binary(),
                "--headless=new",
                "--no-first-run",
                "--disable-background-networking",
                "--disable-extensions",
                "--use-mock-keychain",
                "--window-size=1550,1010",
                f"--user-data-dir={tmp_path}/profile",
                f"--remote-debugging-port={cdp}",
                "about:blank",
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        with connect(_wait_cdp_ws_url(cdp), max_size=None) as socket:
            browser = StudioBrowser(socket)
            browser.call("Page.navigate", url=f"http://127.0.0.1:{port}/")
            browser.click("document.querySelector('textarea.cdx-composer-input')")
            browser.call("Input.insertText", text="Create a sales comparison")
            for event in ("keyDown", "keyUp"):
                browser.call("Input.dispatchKeyEvent", type=event, key="Enter", code="Enter", windowsVirtualKeyCode=13)
            browser.wait("!!document.querySelector('.bih-html-pending')")
            browser.button("仅允许本轮预览")
            until = time.monotonic() + 6
            while len(turns) < 2 and time.monotonic() < until:
                time.sleep(0.03)
            assert len(turns) == 2 and json.loads(turns[1])["error"], turns
            assert browser.js("!document.querySelector('iframe[data-bih-html]')")
            browser.button("信任并运行")
            browser.wait("!!document.querySelector('iframe[data-bih-html]')")
            browser.js("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))")
            trusted.set()
            browser.wait("document.body.innerText.includes('Preview complete')")
            board = browser.js("""document.querySelector('[data-widget-id="parent"]').innerText""")
            assert all(text in board for text in ("Changed", "East", "actual", "goal")), board
            assert len(screenshots) == 2, turns
            assert screenshots[0] != screenshots[1] and all(data.startswith(b"\x89PNG") for data in screenshots)
            # Check pixels of the embedded HTML script's output in the actual child image.
            browser.wait("document.querySelectorAll('.bih-chat-image').length===2")
            pixels = browser.js("""(async()=>{
              const img=document.querySelector('.bih-chat-image');await img.decode();
              const c=document.createElement('canvas');c.width=img.naturalWidth;c.height=img.naturalHeight;
              const g=c.getContext('2d');g.drawImage(img,0,0);
              const pixels=g.getImageData(0,0,c.width,c.height).data;
              let count=0;
              for(let i=0;i<pixels.length;i+=4) if(pixels[i]===233 && pixels[i+1]===14 && pixels[i+2]===215)count++;
              return count;
            })()""")
            assert pixels > 10000, "Missing scripted HTML content in exported PNG"
            # The actual H1, not a similarly named H2 section, owns the hero card.
            title = """document.querySelector('h1.bih-hero-title')"""
            assert browser.js(f"{title}.closest('[data-widget-id]')?.dataset.widgetId") == "__bih_hero"
            assert browser.js(f"{title}.textContent") == "Two tables"
            browser.click(title, hold=0.65)
            browser.click("""document.querySelector('[data-widget-id="__bih_hero"] [data-card-reference-action]')""")
            browser.wait("""document.querySelector('.mention-tag[title="解除引用"]')?.innerText.includes('Two tables')""")
            browser.click("""document.querySelector('.mention-tag[title="解除引用"]')""")
            browser.button("编辑布局")
            browser.click("""document.querySelector('[data-widget-id="parent"] > .bih-widget-title')""")
            # Even on a narrow card, both ends of the toolbar must be accessible.
            assert browser.js("""(() => {
              const bar = document.querySelector('.frame-tools');
              bar.style.maxWidth = '96px';
              bar.scrollLeft = 0;
              const left = bar.querySelector('.grip').getBoundingClientRect().left;
              if (bar.scrollWidth <= bar.clientWidth || left < bar.getBoundingClientRect().left) return false;
              bar.scrollLeft = bar.scrollWidth;
              const right = bar.querySelector('[aria-label="卡片操作"]').getBoundingClientRect().right;
              return right <= bar.getBoundingClientRect().right + 1;
            })()""")
            browser.click("""document.querySelector('.frame-tools [aria-label="卡片操作"]')""")
            browser.button("附到对话")
            width = browser.wait(
                """document.querySelector('.cdx-attach-bar [aria-label="移除附件 parent"] img')?.naturalWidth"""
            )
            assert width == 2 * browser.js("""document.querySelector('[data-widget-id="parent"]').offsetWidth""")
        assets = AssetManager(ws, p).list_assets()
        assert len(assets) == 3 and len(turns) == 4
        journal = next((p.runtime_dir / "sessions").glob("*/events.jsonl")).read_text()
        assert all(item["asset_id"] in journal for item in assets[1:]) and "iVBORw0KGgo" not in journal
        assert assets[0]["asset_id"] not in journal  # Manual attachment is a draft, pending explicit Send.
    finally:
        trusted.set()
        if proc:
            proc.terminate()
            try:
                proc.wait(3)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
        server.should_exit = True
        thread.join(4)
