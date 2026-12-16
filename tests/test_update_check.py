"""Manual update discovery is independent of the configured model and desktop updater."""

import json
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

from bi_harness import __version__
from bi_harness.server import studio
from bi_harness.server.app import create_app


@pytest.fixture
def update_client(isolated_workspace, monkeypatch):
    results = []
    client = httpx.AsyncClient

    def respond(req: httpx.Request):
        assert req.method == "GET" and str(req.url) == studio.RELEASE_MANIFEST
        assert not req.content and "authorization" not in req.headers
        result = results.pop(0)
        if isinstance(result, Exception):
            raise result
        return result

    monkeypatch.setattr(
        studio.httpx, "AsyncClient", lambda **kwargs: client(transport=httpx.MockTransport(respond), **kwargs)
    )
    with TestClient(create_app(isolated_workspace, auth_token="test-sidecar")) as api:
        api.headers["authorization"] = "Bearer test-sidecar"
        yield api, results
        assert not results


def test_no_automatic_check_and_version_alignment(update_client):
    api, _ = update_client
    config = json.loads((Path(__file__).parents[1] / "src-tauri/tauri.conf.json").read_text("utf8"))
    assert config["version"] == api.app.version == __version__
    assert config["plugins"]["updater"]["endpoints"] == [studio.RELEASE_MANIFEST]
    assert api.post("/api/studio/bootstrap?explicit=true").status_code == 200


def test_only_public_version_returned(update_client, monkeypatch):
    api, results = update_client
    monkeypatch.setattr(studio, "__version__", "3.9.10")
    for version, available in (("3.9.9", False), ("3.9.10", False), ("3.10.0", True), ("4.0.0", True)):
        results.append(httpx.Response(200, json={"version": version, "url": "ignored", "notes": "ignored"}))
        response = api.get("/api/studio/update-check")
        assert response.status_code == 200
        assert response.json() == {"version": version, "available": available}


def test_no_manifest_is_not_up_to_date(update_client):
    api, results = update_client
    results.append(httpx.Response(404))
    response = api.get("/api/studio/update-check")
    assert response.status_code == 200
    assert response.json() == {"version": None, "available": False}


def test_update_check_fails_cleanly(update_client):
    api, results = update_client
    results.extend(
        [
            httpx.ConnectTimeout("offline"),
            httpx.Response(503),
            httpx.Response(200, content=b"not json"),
            httpx.Response(200, json={"version": "3.10.0", "padding": "x" * 262144}),
            httpx.Response(200, json=["3.10.0"]),
            *(httpx.Response(200, json={"version": v}) for v in (None, 3, "03.2.0", "3.10", "3.10.0-beta", "v3.4.5")),
        ]
    )
    for _ in range(len(results)):
        response = api.get("/api/studio/update-check")
        assert response.status_code == 502
        assert response.json()["code"] == "UPDATE_CHECK_FAILED"
