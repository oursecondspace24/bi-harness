"""Exercise the actual unzipped BIHX shell and DuckDB WASM without any Studio server."""

import hashlib
import json
import os
import subprocess
import threading
import time
import zipfile
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from bi_harness.export.verifier import _find_chrome_binary, _free_port, _start_static_server, _wait_cdp_ws_url
from bi_harness.page import documents, external, models

# The card only touches WASM in response to a click. Restoring trust on reload must
# not repeat any of the previous in-memory writes or race engine initialization.
HTML = """<button style="width:100%;height:100vh">Compare</button>
<script>
const signal = fixture => top.postMessage({fixture}, '*');
let parentReadable = false;
try { parentReadable = Boolean(parent.document.body); } catch {}
top.postMessage({parentReadable}, '*');
signal('ready');
let compared = false;
document.querySelector('button').onclick = async () => {
  if (compared) {
    signal('navigation');
    location.assign('__TEST_CANARY__');
    return;
  }
  signal('clicked');
  const api = window.bih;
  let step = 'getBoard';
  try {
    const board = await api.getBoard();
    const original = board.widgets.find(w => w.id === 'status').text;
    step = 'read packaged table';
    const source = await api.query({view:'sales', columns:['amount']});
    const amount = Number(source.rows[0].amount);
    step = 'writeDataset';
    const updated = await api.writeDataset('expected', [{target:amount + 3}], board.revision);
    step = 'upsertView';
    const view = await api.upsertView('difference',
      'select target - amount as gap from expected cross join sales', updated.revision);
    step = 'query temporary view';
    const result = await api.query({view:'difference', columns:['gap']});
    const value = `${board.title} / ${original} / ${amount} / ${result.rows[0].gap}`;
    step = 'updateNode';
    await api.updateNode('status', {text:value}, view.revision);
    compared = true;
    signal('compared');
  } catch (e) {
    top.postMessage({testFailure:step + ': ' + String(e)}, '*');
  }
};
</script>"""


def digest(file):
    with file.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


@pytest.fixture
def canary():
    reached = threading.Event()

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path == "/navigation-marker":
                reached.set()
            self.send_response(204)
            self.end_headers()

        def log_message(self, *_):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            yield f"http://127.0.0.1:{server.server_port}/navigation-marker", reached
        finally:
            server.shutdown()


@contextmanager
def browser_session(tmp_path, address):
    from test_preview_browser import StudioBrowser
    from websockets.sync.client import connect

    port = _free_port()
    proc = subprocess.Popen(
        [
            _find_chrome_binary(),
            "--headless=new",
            "--no-first-run",
            "--disable-extensions",
            "--disable-background-networking",
            "--proxy-server=http://127.0.0.1:1",
            "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
            "--use-mock-keychain",
            "--window-size=1280,900",
            f"--user-data-dir={tmp_path}/chrome",
            f"--remote-debugging-port={port}",
            "about:blank",
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        with connect(_wait_cdp_ws_url(port), max_size=None) as socket:
            browser = StudioBrowser(socket)
            browser.call("Page.navigate", url=address)
            yield browser
    finally:
        proc.terminate()
        try:
            proc.wait(3)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()


def wait_for_engine(browser):
    until = time.monotonic() + 45
    while time.monotonic() < until:
        if browser.js("""!!document.querySelector('[data-engine-ready="true"]')"""):
            return
        time.sleep(0.1)
    pytest.fail(f"Offline WASM did not start: {browser.js('document.body.innerText.slice(-800)')}")


@pytest.mark.skipif(os.environ.get("BIH_TEST_BROWSER") != "1", reason="Requires local Chrome and the export build")
def test_bihx_v3_offline_html_local_trust_and_transient_changes(isolated_workspace, tmp_path, canary):
    ws = isolated_workspace
    canary_url, reached = canary
    data_dir = tmp_path / "author"
    data_dir.mkdir()
    project = ws.open_folder(data_dir, initialize=True)
    (data_dir / "sales.csv").write_text("amount\n17\n", encoding="utf8")
    widgets = [
        {"type": "text", "id": "status", "title": "Status", "text": "Original"},
        {
            "type": "html",
            "id": "app",
            "title": "Interactive",
            "html": HTML.replace("__TEST_CANARY__", canary_url),
            "height": 120,
        },
    ]
    draft = documents.create_draft(ws, project, "Shared", [], widgets)
    doc = documents.document(project, draft["document_id"])
    models.ingest(ws, doc, "sales.csv", "sales")
    external.pack(ws, doc, "snapshot")
    package = tmp_path / "shared.bihx"
    documents.save(ws, doc, package)
    before = digest(package)
    directory = tmp_path / "recipient"
    with zipfile.ZipFile(package) as archive:
        manifest = json.loads(archive.read("manifest.json"))
        assert manifest["version"] == 3 and "datasets/sales.parquet" in archive.namelist()
        archive.extractall(directory)
    server, port = _start_static_server(directory)
    try:
        with browser_session(tmp_path, f"http://127.0.0.1:{port}/index.html") as browser:
            wait_for_engine(browser)
            status = """document.querySelector('[data-widget-id="status"]')?.innerText"""
            frame = "document.querySelector('iframe[data-bih-html]')"
            assert browser.js(status) == "Original"
            assert browser.js(f"!{frame}")
            browser.wait("!!document.querySelector('.bih-html-pending')")
            browser.js(
                """window.addEventListener('message', e => {
                    const shell = document.querySelector('iframe[data-bih-html]')?.contentWindow;
                    if (!shell || e.source !== shell.frames[0]) return;
                    if(e.data?.fixture) window.fixture=e.data.fixture;
                    if(e.data?.testFailure) window.testFailure=e.data.testFailure;
                    if(typeof e.data?.parentReadable === 'boolean') window.parentReadable=e.data.parentReadable;
                })"""
            )
            browser.button("信任并运行")
            browser.wait(f"!!{frame}")
            browser.wait("window.fixture === 'ready'")
            assert browser.js("window.parentReadable") is False
            browser.click(frame)
            value = browser.wait(f"window.testFailure || (window.fixture === 'compared' && {status})")
            assert value == "Shared / Original / 17 / 3", value
            browser.click(frame)
            browser.wait("window.fixture === 'navigation'")
            assert not reached.wait(1), "Sandboxed HTML initiated an HTTP navigation"
            # Navigate away to dispose of the worker and the React state before reopening.
            browser.call("Page.navigate", url="about:blank")
            browser.wait("location.href === 'about:blank'")
            browser.call("Page.navigate", url=f"http://127.0.0.1:{port}/index.html")
            wait_for_engine(browser)
            browser.wait(f"!!{frame}")  # Chrome remembers the local trust choice, never the data edits.
            assert browser.js(status) == "Original"
    finally:
        server.shutdown()
        server.server_close()
    assert digest(package) == before
    expected = manifest["sha256"]
    assert {
        p.relative_to(directory).as_posix(): digest(p)
        for p in directory.rglob("*")
        if p.is_file() and p.name != "manifest.json"
    } == expected
    with zipfile.ZipFile(package) as archive:
        assert (directory / "manifest.json").read_bytes() == archive.read("manifest.json")
