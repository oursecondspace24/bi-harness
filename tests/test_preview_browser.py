"""Opt-in Studio test with an isolated Chrome profile, synthetic CSVs and a deterministic model."""

import asyncio
import base64
import json
import os
import subprocess
import threading
import time
from contextlib import contextmanager

import pytest
import uvicorn

from bi_harness.agent import llm_config, runner
from bi_harness.assets.manager import AssetManager
from bi_harness.core.global_config import save_global_settings
from bi_harness.export.verifier import _find_chrome_binary, _free_port, _wait_cdp_ws_url
from bi_harness.page import documents
from bi_harness.page.manager import PageManager
from bi_harness.server.app import create_app

pytestmark = pytest.mark.skipif(
    os.environ.get("BIH_TEST_BROWSER") != "1", reason="Requires local Chrome and a built Studio"
)


# Read the actual CodeMirror surface, excluding placeholder and token action buttons.
EDITOR = "document.querySelector('.bih-md-composer .cm-content[contenteditable=true]')"
EDITOR_TEXT = r"""(() => {
    const editor = document.querySelector('.bih-md-composer .cm-content');
    if (!editor) return null;
    return [...editor.querySelectorAll('.cm-line')].map(line => {
        const copy = line.cloneNode(true);
        copy.querySelectorAll('.cm-placeholder, button').forEach(node => node.remove());
        return copy.textContent;
    }).join('\n');
})()"""


class StudioBrowser:
    def __init__(self, socket, session_id=None):
        self.socket = socket
        self.session_id = session_id
        self.seq = 0

    def call(self, method, **params):
        self.seq += 1
        command = dict(id=self.seq, method=method, params=params)
        if self.session_id:
            command["sessionId"] = self.session_id
        self.socket.send(json.dumps(command))
        while True:
            message = json.loads(self.socket.recv(timeout=15))
            if message.get("id") == self.seq and message.get("sessionId") == self.session_id:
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
            """(async () => {
          const el = ("""
            + target
            + """); if(!el || el.disabled) return;
          el.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});
          // A focus restoration or the editor toolbar can move the target on
          // the next frame. Dispatch a real click only after the hit box settles.
          await new Promise(r=>requestAnimationFrame(r));
          const a = el.getBoundingClientRect();
          await new Promise(r=>requestAnimationFrame(r));
          const b = el.getBoundingClientRect();
          if(!el.isConnected || a.x !== b.x || a.y !== b.y || !b.width || !b.height)return;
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

    def choose(self, option):
        self.click(
            f"""document.querySelector('.cdx-composer-box .bih-inline-choice [aria-label="{option}"]')?.closest('label')"""
        )

    def key(self, key, modifiers=0):
        code = {"Enter": 13, "Backspace": 8}[key]
        for event in ("keyDown", "keyUp"):
            self.call(
                "Input.dispatchKeyEvent", type=event, key=key, code=key, windowsVirtualKeyCode=code, modifiers=modifiers
            )
        # The composer restores the caret on the next frame after accepting or removing a token.
        self.js("new Promise(resolve => requestAnimationFrame(() => resolve(true)))")


def exercise_queue(browser):
    # The synthetic model is paused, so neither queue item can start before withdrawal.
    rows = "document.querySelectorAll('.hs-queue')"
    for n, (modifier, message) in enumerate([(1, "按月份统计"), (4, "先分析差额")], 1):  # Alt, Meta
        browser.click(EDITOR)
        browser.call("Input.insertText", text=message)
        browser.wait("document.querySelector('.bih-enqueue')?.textContent === '引导'")
        browser.key("Enter", modifier)
        browser.wait(f"{rows}.length === {n} && {EDITOR_TEXT} === ''")
    assert browser.js(f"{rows}[0].innerText.includes('按月份统计')")
    browser.click(f"{rows}[1].querySelector('button')")
    browser.wait(f"{rows}[0].innerText.includes('先分析差额')")
    browser.button("撤回")
    browser.wait(f"{rows}.length === 1 && {EDITOR_TEXT} === '先分析差额'")
    browser.button("撤回")
    browser.wait(f"{rows}.length === 0 && {EDITOR_TEXT} === '先分析差额\\n按月份统计'")


@contextmanager
def studio_browser(ws, root, *, permission, model="mock"):
    from websockets.sync.client import connect

    llm_config.save_provider(
        {
            "name": "Offline test",
            "protocol": "openai",
            "model": model,
            "api_key": "synthetic",
            "base_url": "http://127.0.0.1:1/v1",
        }
    )
    save_global_settings({"default_permission_mode": permission})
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
                f"--user-data-dir={root.parent}/profile",
                f"--remote-debugging-port={cdp}",
                "about:blank",
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        with connect(_wait_cdp_ws_url(cdp, timeout=30), max_size=None) as socket:
            browser = StudioBrowser(socket)
            browser.call("Page.navigate", url=f"http://127.0.0.1:{port}/")
            yield browser
    finally:
        if proc:
            proc.terminate()
            try:
                proc.wait(3)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
        server.should_exit = True
        thread.join(4)


def tool_step(index, calls):
    return {
        "kind": "step_complete",
        "content": "",
        "tool_calls": [
            {
                "type": "function",
                "id": f"{index}-{i}",
                "function": {"name": name, "arguments": json.dumps(args)},
            }
            for i, (name, args) in enumerate(calls)
        ],
    }


def test_inline_skill_with_stalled_sql_approval(isolated_workspace, tmp_path, monkeypatch):
    """Hold SSE before approval, including after navigation. Only the independent replay can unblock it."""
    from bi_harness.agent.job_manager import AgentJobManager
    from bi_harness.skills.manager import SkillManager

    root = tmp_path / "approval"
    root.mkdir()
    project = isolated_workspace.open_folder(root, initialize=True)
    gap = SkillManager(isolated_workspace, project).load_skill("gap")["skill_md"]
    sql = "SELECT 42 AS gap"
    calls, sent = [], []
    preview_ready = threading.Event()
    release = threading.Event()
    subscribe, execute = AgentJobManager.subscribe, runner._execute_tool_async

    async def buffered(self, *args, **kwargs):
        async for event in subscribe(self, *args, **kwargs):
            if event["type"] == "approval_required":
                while not release.is_set():
                    await asyncio.sleep(0.05)
            yield event

    async def track(ws, p, name, args):
        calls.append(name)
        if name == "sql_run":
            release.set()
        return await execute(ws, p, name, args)

    async def respond(_client, _url, _headers, payload):
        sent.append(payload)
        if len(sent) == 1:
            while not preview_ready.is_set():
                await asyncio.sleep(0.05)
            yield tool_step(1, [("skill_load", {"skill_name": "gap"}), ("sql_run", {"sql": sql})])
        else:
            yield {"kind": "text_delta", "delta": "已核对渠道。"}
            yield {"kind": "step_complete", "tool_calls": []}

    monkeypatch.setattr(AgentJobManager, "subscribe", buffered)
    monkeypatch.setattr(runner, "_stream_openai_step", respond)
    monkeypatch.setattr(runner, "_execute_tool_async", track)
    with studio_browser(isolated_workspace, root, permission="strict", model="gpt-6.3-astra-baidu-oneapi") as browser:
        card = "document.querySelector('.cdx-composer-box .bih-inline-choice')"
        statement = """document.querySelector('[data-tool="sql_run"] .bih-command code')"""
        try:
            browser.click("""document.querySelector('button[title="切换思考强度"]')""")
            browser.click(
                """[...document.querySelectorAll('[role="menuitemradio"]')]
                    .find(b=>b.firstElementChild?.textContent==='高 (high)')"""
            )
            browser.click(EDITOR)
            browser.call("Input.insertText", text="核对销售渠道与 CRM 的差异 /ga")
            browser.click("[...document.querySelectorAll('.cdx-slash-item')].find(b=>b.innerText.includes('/gap'))")
            browser.wait(f"{EDITOR_TEXT}.trim().endsWith('/gap')")
            browser.key("Enter")
            browser.click("""document.querySelector('.hs-chat-head button[title="展开预览"]')""")
            browser.call("Emulation.setDeviceMetricsOverride", width=620, height=610, deviceScaleFactor=1, mobile=False)
            browser.wait("document.querySelector('.hs-chat').hidden")
            preview_ready.set()
            browser.wait(f"{card}?.querySelector('pre')?.textContent === '{sql}'")
            browser.wait(f"{card}.getBoundingClientRect().height > 0 && document.querySelector('.hs-preview').hidden")
            browser.wait(f"{card}.querySelector('.bih-choice-actions').getBoundingClientRect().bottom <= innerHeight")
            browser.call("Emulation.clearDeviceMetricsOverride")
            assert sent[0]["reasoning_effort"] == "high" and gap in sent[0]["messages"][0]["content"]
            assert calls == ["skill_load"]
            assert browser.js(f"{statement}.textContent") == sql
            assert browser.js("""document.querySelector('[data-tool="skill_load"] .bih-command').innerText""") == "gap"
            assert "等待授权" in browser.js("document.querySelector('.cdx-live-status').innerText")
            assert not browser.js("!!document.querySelector('.bih-reasoning')")
            browser.button("新聊天")
            browser.wait(f"{EDITOR} && !{card}")
            browser.click("document.querySelector('.hs-session .hs-row-main')")
            browser.wait(f"{card}?.querySelector('pre')?.textContent === '{sql}'")
            assert not browser.js(f"!!{card}.querySelector('input:checked')")
            assert calls == ["skill_load"]
            browser.choose("允许一次")
            browser.button("确认选择")
            browser.wait("document.querySelector('.cdx-msg-assistant:not(.cdx-msg-live)')?.innerText.includes('已核对渠道。')")
            assert calls == ["skill_load", "sql_run"]
            assert browser.js(f"{statement}.textContent") == sql
            assert browser.js("""document.querySelectorAll('[data-tool="sql_run"]').length""") == 1
            assert "返回 1 行" in browser.js("""document.querySelector('[data-tool="sql_run"]').innerText""")
        finally:
            preview_ready.set()
            release.set()


def test_inline_questions_approvals_and_turn_history(isolated_workspace, tmp_path, monkeypatch):
    root = tmp_path / "trace"
    root.mkdir()
    isolated_workspace.open_folder(root, initialize=True)
    commands = ["echo report", "exit 7", "echo skipped"]
    calls = [
        ("ask_user_choice", {"question": "按什么维度分析？", "options": ["地区", "月份"], "allow_multi": True}),
        *(("terminal_run", {"command": cmd}) for cmd in commands),
    ]

    async def respond(_client, _url, _headers, payload):
        if payload["messages"][-1]["role"] == "user":
            yield {"kind": "reasoning_delta", "delta": "先确认分析维度。"}
            yield tool_step(0, calls)
        else:
            yield {"kind": "text_delta", "delta": "已完成检查。"}
            yield {"kind": "step_complete", "tool_calls": []}

    monkeypatch.setattr(runner, "_stream_openai_step", respond)
    with studio_browser(isolated_workspace, root, permission="strict") as browser:
        inline = "document.querySelector('.cdx-composer-box .bih-inline-choice')"
        browser.click(EDITOR)
        browser.call("Input.insertText", text="/grill-me 销售分析")
        browser.key("Enter")
        browser.wait(f"{inline}?.innerText.includes('按什么维度分析？')")
        assert browser.js(f"!{EDITOR} && !{inline}.closest('[role=dialog]')")
        assert browser.js(
            "document.querySelector('.cdx-msg-live .bih-reasoning[open]')?.innerText.includes('先确认分析维度。')"
        )
        browser.choose("地区")
        browser.choose("月份")
        browser.button("提交并继续")
        for cmd, decision in zip(commands, ["允许一次", "允许一次", "拒绝"], strict=True):
            browser.wait(f"{inline}?.querySelector('pre')?.textContent === '{cmd}'")
            assert browser.js(f"!{inline}.closest('[role=dialog]') && !{inline}.querySelector('input:checked')")
            browser.choose(decision)
            browser.button("确认选择")

        # Switch away and return: the checks below must be served from durable history, not the SSE buffer.
        done = "document.querySelector('.cdx-msg-assistant:not(.cdx-msg-live)')?.innerText.includes('已完成检查。')"
        browser.wait(done)
        browser.button("新聊天")
        browser.wait(f"{EDITOR} && !document.querySelector('.cdx-msg-assistant')")
        browser.click("document.querySelector('.hs-session .hs-row-main')")
        browser.wait(done)
        browser.click("document.querySelector('.bih-reasoning summary')")
        browser.wait("document.querySelector('.bih-reasoning[open]')?.innerText.includes('先确认分析维度。')")
        assert browser.js("document.querySelector('.bih-question').textContent") == "按什么维度分析？"
        assert browser.js("document.querySelector('.bih-answered div').textContent") == "地区 · 月份"
        assert browser.js("[...document.querySelectorAll('.bih-command')].map(el=>el.textContent)") == commands
        ok, failed, rejected = browser.js(
            """[...document.querySelectorAll('[data-tool="terminal_run"] .bih-activity-head')].map(el=>el.innerText)"""
        )
        assert "成功" in ok and "退出码 0" in ok
        assert "失败" in failed and "退出码 7" in failed
        assert "已拒绝" in rejected and "退出码" not in rejected
        browser.click("document.querySelector('.bih-output summary')")
        browser.wait("document.querySelector('.bih-output[open] pre')?.innerText.trim() === 'report'")

        ring = "document.querySelector('.cdx-ctx-ring-btn')"
        browser.click(ring)
        assert not browser.js(f"{ring}.textContent.trim()")
        browser.wait("document.querySelector('.bih-context-info [role=meter]')?.getAttribute('aria-valuenow')")
        assert "手动压缩" in browser.js("document.querySelector('.bih-context-info').innerText")
        browser.click("""document.querySelector('.bih-context-info [aria-label="关闭详情"]')""")
        assert not browser.js("performance.getEntriesByType('resource').some(r=>r.name.includes('/chat/compact'))")


def test_two_table_agent_preview_patch_preview(isolated_workspace, tmp_path, monkeypatch):
    ws = isolated_workspace
    root = tmp_path / "synthetic"
    root.mkdir()
    p = ws.open_folder(root, initialize=True)
    for source, number in [("actual", 1234), ("goal", 1357)]:
        (root / f"{source}.csv").write_text(f"region,sales\nEast,{number}\n")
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
            if not await asyncio.to_thread(trusted.wait, 30):
                raise RuntimeError("No trust decision")
        if index and isinstance(last, list):
            screenshots.append(base64.b64decode(last[-1]["image_url"]["url"].split(",")[1]))
        if index >= len(calls):
            yield {"kind": "text_delta", "delta": "Preview complete"}
            yield {"kind": "step_complete", "content": "Preview complete", "tool_calls": []}
        else:
            yield tool_step(index, calls[index])

    monkeypatch.setattr(runner, "_stream_openai_step", respond)
    with studio_browser(ws, root, permission="full") as browser:
        try:
            browser.click(EDITOR)
            browser.call("Input.insertText", text="请对比销售额 /pl")
            browser.wait("document.querySelector('.cdx-slash-item.active code')?.textContent === '/plan'")
            browser.key("Enter")
            browser.wait("document.querySelector('.cm-tok-slash')?.textContent === '/plan'")
            assert browser.js(EDITOR_TEXT) == "请对比销售额 /plan "
            browser.key("Backspace")
            assert browser.js(EDITOR_TEXT) == "请对比销售额 "
            assert browser.js("!document.querySelector('.cm-tok-slash')")
            browser.call("Input.insertText", text="@actual")
            browser.wait("document.querySelector('.bih-mentions [aria-selected=true]')?.title === 'actual.csv'")
            browser.key("Enter")
            browser.wait("""!!document.querySelector('.cm-tok-file[data-file-path="actual.csv"]')""")
            assert browser.js(EDITOR_TEXT) == "请对比销售额 @actual.csv "
            assert browser.js("!document.querySelector('.cm-tok-card')")
            assert not turns
            browser.key("Enter")
            browser.wait("!!document.querySelector('.bih-html-pending')")
            assert "actual.csv" in turns[0] and "/plan" not in turns[0]
            browser.choose("仅允许本轮预览")
            browser.button("确认选择")
            until = time.monotonic() + 6
            while len(turns) < 2 and time.monotonic() < until:
                time.sleep(0.03)
            assert len(turns) == 2 and json.loads(turns[1])["error"], turns
            assert browser.js("!document.querySelector('iframe[data-bih-html]')")
            exercise_queue(browser)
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
            browser.click(
                """document.querySelector('[data-widget-id="__bih_hero"] button[aria-label="引用卡片 Two tables"]')"""
            )
            browser.wait(
                """document.querySelector('.cm-tok-card .cm-tok-label')?.textContent === 'Two tables'"""
            )
            browser.wait(f"document.activeElement === {EDITOR}")
            browser.click("""document.querySelector('.cm-tok-card [title="解除引用"]')""")
            browser.wait("!document.querySelector('.cm-tok-card')")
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
        finally:
            trusted.set()
        assets = AssetManager(ws, p).list_assets()
        assert len(assets) == 3 and len(turns) == 4
        journal = next((p.runtime_dir / "sessions").glob("*/events.jsonl")).read_text()
        events = [json.loads(line) for line in journal.splitlines()]
        [user] = [e["data"] for e in events if e["type"] == "message" and e["data"]["role"] == "user"]
        assert user["file_refs"] == ["actual.csv"] and not user["target_widget_id"]
        queue_events = [e for e in events if e["type"] in {"queued", "queue_priority", "withdrawn"}]
        assert [e["type"] for e in queue_events] == ["queued", "queued", "queue_priority", "withdrawn", "withdrawn"]
        assert queue_events[1]["turn_id"] == queue_events[2]["turn_id"] == queue_events[3]["turn_id"]
        assert queue_events[0]["turn_id"] == queue_events[4]["turn_id"]
        assert all(item["asset_id"] in journal for item in assets[1:]) and "iVBORw0KGgo" not in journal
        assert assets[0]["asset_id"] not in journal  # Manual attachment is a draft, pending explicit Send.


def test_detached_board_tracks_only_its_own_draft(isolated_workspace, tmp_path):
    ws = isolated_workspace
    root = tmp_path / "dashboards"
    root.mkdir()
    project = ws.open_folder(root, initialize=True)

    def draft(title):
        widgets = [{"type": "text", "id": "status", "title": "Status", "text": title + " initial"}]
        return documents.create_draft(ws, project, title, [], widgets)["document_id"]

    first = draft("North")
    draft("South")
    manager = PageManager(ws, documents.document(project, first))
    with studio_browser(ws, root, permission="strict") as main:
        main_id = main.call("Target.getTargetInfo")["targetInfo"]["targetId"]

        def popups():
            return [
                page["targetId"]
                for page in main.call("Target.getTargets")["targetInfos"]
                if page["type"] == "page" and page["targetId"] != main_id
            ]

        def detach():
            main.click("""document.querySelector('button[title="在独立窗口打开看板"]')""")
            main.wait("document.querySelector('.hs-preview').hidden")

        rows = "[...document.querySelectorAll('.hs-board-row .hs-row-main')]"
        main.click("""document.querySelector('.hs-chat-head button[title="更多操作"]')""")
        main.button("项目看板")
        main.click(f"{rows}.find(b => b.textContent.includes('North'))")
        detach()
        [target] = popups()
        session = main.call("Target.attachToTarget", targetId=target, flatten=True)
        display = StudioBrowser(main.socket, session["sessionId"])
        card = """document.querySelector('[data-widget-id="status"]')"""
        display.wait(f"{card}?.innerText.includes('North initial')")
        assert display.js("Object.fromEntries(new URLSearchParams(location.search))") == {
            "display": "board",
            "project": project.project_id,
            "document": first,
        }
        assert not display.js("!!document.querySelector('.hs-chat,.hs-preview-head,.frame-tools')")
        display.js("window.originalHero = document.querySelector('.hs-board-display h1'); true")

        # A portrait display and a wide monitor must both keep the board accessible.
        for width in (390, 1600):
            display.call("Emulation.setDeviceMetricsOverride", width=width, height=800, deviceScaleFactor=1, mobile=False)
            display.wait(f"innerWidth === {width} && {card}.getBoundingClientRect().right <= innerWidth")

        # Reopening must raise the existing window without reloading its interactive state.
        main.call("Page.bringToFront")
        main.click("""document.querySelector('button[title="展开预览"]')""")
        detach()
        assert popups() == [target]
        main.call("Page.bringToFront")
        main.click(f"{rows}.find(b => b.textContent.includes('South'))")
        main.wait(f"{card}?.innerText.includes('South initial')")

        # A backend edit to the original draft should reach only the detached window.
        manager.patch_widget(widget_id="status", patch={"text": "North changed"})
        display.wait(f"{card}?.innerText.includes('North changed')")
        assert display.js("window.originalHero?.isConnected && window.originalHero.textContent === 'North'")
        assert main.js(f"{card}.innerText.includes('South initial')")
        main.call("Target.closeTarget", targetId=target)
        main.click(EDITOR)
        main.call("Input.insertText", text="继续编辑")
        main.wait(f"{EDITOR_TEXT} === '继续编辑'")
