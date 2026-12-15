"""End-to-end lifecycle for synthetic skills, with no live model, Git or network."""

import asyncio
import io
import json
import zipfile
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
from fastapi.testclient import TestClient

from bi_harness.agent import llm_config, runner
from bi_harness.agent.approvals import ApprovalBroker
from bi_harness.core.errors import NotFoundError
from bi_harness.core.global_config import get_bih_home
from bi_harness.core.workspace import Workspace
from bi_harness.server.app import create_app
from bi_harness.skills import registry
from bi_harness.skills.manager import SkillManager


@pytest.fixture
def workspace(tmp_path, monkeypatch):
    for key, folder in [
        ("HOME", "home"),
        ("USERPROFILE", "home"),
        ("BIH_HOME", "settings"),
        ("BIH_DOCUMENTS_DIR", "docs"),
    ]:
        location = tmp_path / folder
        location.mkdir(exist_ok=True)
        monkeypatch.setenv(key, str(location))
    for key in (
        "BIH_DATA_DIR",
        "BIH_WORKSPACE",
        "BIH_AUTH_TOKEN",
        "BIH_LLM_API_KEY",
        "OPENAI_API_KEY",
        "ANTHROPIC_API_KEY",
    ):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setattr(llm_config, "CLAUDE_SETTINGS_PATH", tmp_path / "no-claude.json")
    monkeypatch.setattr(registry, "_PREVIEWS", {})
    root = tmp_path / "ws"
    (root / "shared").mkdir(parents=True)
    (root / "shared" / "INDEX.md").write_text("# Test", encoding="utf8")
    ws = Workspace(root)
    ws.init_project("sales")
    ws.init_project("other")
    yield ws
    for token in list(registry._PREVIEWS):
        registry.discard(token)


def markdown(version="1.0.0", name="demo"):
    return f"---\nname: {name}\nversion: {version}\ndescription: Sample task\n---\n# Demo {version}\nOnly use synthetic data.\n"


def skill(root, version="1.0.0", name="demo"):
    (root / "scripts").mkdir(parents=True, exist_ok=True)
    (root / "SKILL.md").write_text(markdown(version, name), encoding="utf8")
    (root / "scripts" / "report.py").write_text('raise RuntimeError("not an installer")\n', encoding="utf8")
    return root


def post(client, route, **params):
    resp = client.post("/api/skills/" + route, json=params)
    assert resp.is_success, resp.text
    return resp.json()


def items(client, project="sales"):
    result = client.get("/api/skills/manage", params={"project_id": project} if project else {})
    assert result.is_success, result.text
    return result.json()["skills"]


@pytest.mark.parametrize("scope", ["project", "user"])
def test_preview_discard_install_update_and_remove(workspace, tmp_path, scope):
    client = TestClient(create_app(workspace))
    p = workspace.get_project("sales")
    manager = SkillManager(workspace, p)
    src = skill(tmp_path / "source")
    args = {
        "source": str(src / "SKILL.md"),
        "scope": scope,
        **({"project_id": "sales"} if scope == "project" else {}),
    }
    folder = (p.local_skills_dir if scope == "project" else get_bih_home() / "skills") / "demo"
    pending = post(client, "preview", **args)
    assert pending["name"] == "demo" and pending["title"] == "Demo 1.0.0"
    assert pending["scripts"] == ["scripts/report.py"] and not pending["overwrite"]
    assert not folder.exists() and items(client) == []
    assert post(client, "discard", token=pending["token"])["ok"]
    assert client.post("/api/skills/install", json={"token": pending["token"]}).status_code == 400
    assert not folder.exists()
    approved = post(client, "preview", **args)
    skill(src, "2.0.0")
    assert post(client, "install", token=approved["token"]) == {"ok": True, "name": "demo", "scope": scope}
    # Install the frozen preview, not new edits to the source.
    assert manager.load_skill("demo")["skill_md"] == markdown()
    assert client.post("/api/skills/install", json={"token": approved["token"]}).status_code == 400
    (first,) = items(client)
    assert first["removable"] and first["enabled"] and first["scope"] == scope
    assert first["source"] == str(src.resolve()) and first["revision"] == approved["revision"]
    assert bool(items(client, "other")) == (scope == "user")
    assert bool(items(client, None)) == (scope == "user")
    update = post(client, "preview", **args)
    assert update["overwrite"] and update["revision"] != first["revision"]
    post(client, "install", token=update["token"])
    (updated,) = items(client)
    assert updated["id"] == first["id"] and updated["version"] == "2.0.0"
    assert manager.load_skill("demo")["skill_md"] == markdown("2.0.0")
    post(client, "change", action="remove", scope=scope, project_id="sales", id=first["id"])
    assert not folder.exists() and not items(client) and src.is_dir()
    with pytest.raises(NotFoundError):
        manager.load_skill("demo")


def test_project_override_global_and_builtin_fallback(workspace, tmp_path):
    client = TestClient(create_app(workspace))
    local = SkillManager(workspace, workspace.get_project("sales"))
    other = SkillManager(workspace, workspace.get_project("other"))
    skill(workspace.skills_dir / "demo", "1.0.0")
    for scope, version in [("user", "2.0.0"), ("project", "3.0.0")]:
        src = skill(tmp_path / scope, version)
        preview = post(client, "preview", source=str(src), project_id="sales", scope=scope)
        post(client, "install", token=preview["token"])
    catalog = {item["scope"]: item for item in items(client)}
    assert catalog["user"]["shadowed"] and catalog["builtin"]["shadowed"]
    assert not catalog["project"]["shadowed"]
    assert [s["scope"] for s in local.list_skills()] == ["project"]
    assert [s["scope"] for s in other.list_skills()] == ["global"]

    def change(item, action, scope="project"):
        return post(client, "change", project_id="sales", scope=scope, action=action, id=catalog[item]["id"])

    change("project", "disable")
    assert local.load_skill("demo")["skill_md"] == markdown("2.0.0")
    change("user", "disable", "user")
    assert local.load_skill("demo")["skill_md"] == other.load_skill("demo")["skill_md"] == markdown()
    change("user", "enable")
    assert local.load_skill("demo")["skill_md"] == markdown("2.0.0")
    assert other.load_skill("demo")["skill_md"] == markdown()
    change("project", "enable")
    assert local.load_skill("demo")["skill_md"] == markdown("3.0.0")
    change("project", "disable")
    change("user", "disable")
    change("builtin", "disable")
    assert local.list_skills() == [] and other.list_skills()
    with pytest.raises(NotFoundError):
        local.load_skill("demo")
    assert (
        client.post("/api/skills/change", json={"action": "remove", "id": catalog["builtin"]["id"]}).status_code
        == 400
    )
    assert (workspace.skills_dir / "demo" / "SKILL.md").is_file()


def test_concurrent_previews_cannot_clobber_newer_install(workspace, tmp_path):
    client = TestClient(create_app(workspace))
    source = skill(tmp_path / "source")
    old = post(client, "preview", source=str(source))
    fresh = post(client, "preview", source=str(skill(source, "2.0.0")))
    post(client, "install", token=fresh["token"])
    assert client.post("/api/skills/install", json={"token": old["token"]}).status_code == 409
    assert SkillManager(workspace).load_skill("demo")["skill_md"] == markdown("2.0.0")
    assert not registry._PREVIEWS


def test_expired_preview_leaves_installed_version_untouched(workspace, tmp_path, monkeypatch):
    client = TestClient(create_app(workspace))
    source = skill(tmp_path / "source")
    old = post(client, "preview", source=str(source))
    post(client, "install", token=old["token"])
    fresh = post(client, "preview", source=str(skill(source, "2.0.0")))
    now = registry.time.monotonic()
    monkeypatch.setattr(registry, "time", SimpleNamespace(monotonic=lambda: now + 601))
    assert client.post("/api/skills/install", json={"token": fresh["token"]}).status_code == 409
    assert SkillManager(workspace).load_skill("demo")["skill_md"] == markdown()
    assert not registry._PREVIEWS


def test_select_unique_subdir_and_preserve_unmanaged_local_skill(workspace, tmp_path):
    client = TestClient(create_app(workspace))
    p = workspace.get_project("sales")
    root = tmp_path / "multiple"
    skill(root / "demo")
    skill(root / "second", name="second")
    args = {"project_id": "sales", "scope": "project", "source": str(root)}
    assert client.post("/api/skills/preview", json=args).status_code == 400
    skill(p.local_skills_dir / "demo", "3.0.0")
    assert client.post("/api/skills/preview", json={**args, "subdir": "demo"}).status_code == 400
    info = post(client, "preview", **args, subdir="second")
    post(client, "install", token=info["token"])
    manager = SkillManager(workspace, p)
    assert {s["name"]: s["removable"] for s in manager.list_skills()} == {"demo": False, "second": True}
    assert manager.load_skill("demo")["skill_md"] == markdown("3.0.0")


def test_preview_uses_source_name_and_skips_broken_optional_metadata(workspace, tmp_path):
    client = TestClient(create_app(workspace))
    source = skill(tmp_path / "regional-sales")
    (source / "skill.json").write_text('{"version":"1.2.3"}', encoding="utf8")
    info = post(client, "preview", source=str(source))
    assert info["name"] == info["title"] == "regional-sales"
    post(client, "install", token=info["token"])
    broken = skill(workspace.skills_dir / "broken")
    for invalid in ([], {"macros_file": None}, {"audits": [{"name": "a", "script": []}]}):
        (broken / "skill.json").write_text(json.dumps(invalid), encoding="utf8")
        assert [s["name"] for s in SkillManager(workspace).list_skills()] == ["regional-sales"]
        assert client.post("/api/skills/preview", json={"source": str(broken)}).status_code == 400


@pytest.mark.parametrize("kind", ["zip", "https-zip", "https-markdown", "git"])
def test_preview_sources_without_network(workspace, tmp_path, monkeypatch, kind):
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, "w") as z:
        z.writestr("demo/SKILL.md", markdown())
        z.writestr("demo/notes.txt", "notes")
    local = tmp_path / "archive.zip"
    local.write_bytes(archive.getvalue())
    source = {
        "zip": str(local),
        "https-zip": "https://skills.test/archive.zip",
        "https-markdown": "https://skills.test/demo/SKILL.md",
        "git": "https://skills.test/team.git",
    }[kind]

    @contextmanager
    def stream(method, url, **kwargs):
        assert kind.startswith("https-") and method == "GET" and url == source
        payload = markdown().encode() if kind == "https-markdown" else archive.getvalue()
        yield httpx.Response(200, content=payload, request=httpx.Request(method, url))

    def clone(args, **kwargs):
        assert kind == "git" and args[:2] == ["git", "clone"] and args[-2] == source
        assert args[args.index("--branch") + 1] == "stable"
        skill(Path(args[-1]) / "team" / "demo")

    monkeypatch.setattr(registry.httpx, "stream", stream)
    monkeypatch.setattr(
        registry,
        "subprocess",
        SimpleNamespace(
            run=clone, check_output=lambda *a, **kw: "abc123\n", DEVNULL=-1, SubprocessError=RuntimeError
        ),
    )
    monkeypatch.setattr(registry.shutil, "which", lambda name: name)
    client = TestClient(create_app(workspace))
    git = {"ref": "stable", "subdir": "team/demo"} if kind == "git" else {}
    info = post(client, "preview", source=source, **git)
    assert info["name"] == "demo" and info["source"] == source and not items(client)
    post(client, "install", token=info["token"])
    (installed,) = items(client)
    assert installed["source"] == source and installed["revision"] == info["revision"]
    if kind == "git":
        assert (
            installed["revision"] == "abc123"
            and installed["ref"] == "stable"
            and installed["subdir"] == "team/demo"
        )
    assert SkillManager(workspace).load_skill("demo")["skill_md"] == markdown()


@pytest.mark.asyncio
@pytest.mark.parametrize("decision", ["allow_once", "reject"])
async def test_agent_skill_install_always_needs_single_approval_even_full(workspace, monkeypatch, decision):
    p = workspace.get_project("sales")
    src = skill(p.root / "incoming")
    broker = ApprovalBroker()
    monkeypatch.setattr(runner, "GLOBAL_APPROVAL_BROKER", broker)

    async def respond(_client, _url, _headers, payload):
        if len(payload["messages"]) == 2:
            assert any(t["function"]["name"] == "skill_install" for t in payload["tools"])
            fn = {"name": "skill_install", "arguments": json.dumps({"source": "incoming", "scope": "project"})}
            calls = [{"id": "tool-install", "function": fn, "type": "function"}]
            yield {"kind": "step_complete", "content": "", "tool_calls": calls}
        else:
            yield {"kind": "text_delta", "delta": "completed"}
            yield {"kind": "step_complete", "content": "completed", "tool_calls": []}

    monkeypatch.setattr(runner, "_stream_openai_step", respond)
    events = []
    target = p.local_skills_dir / "demo"
    async with asyncio.timeout(4):
        async for event in runner.run_agent_turn_stream(
            workspace,
            p,
            user_message="Install incoming skill",
            permission_mode="full",
            llm_override={
                "api_key": "test-only",
                "protocol": "openai",
                "base_url": "http://mock.test/v1",
                "model": "synthetic",
            },
        ):
            events.append(event)
            if event["type"] == "approval_required":
                approval = event["approval"]
                assert approval["tool_name"] == "skill_install" and approval["args"]["scope"] == "project"
                assert "token" not in approval["args"] and approval["args"]["scripts"] == ["scripts/report.py"]
                assert not target.exists()
                aid = approval["approval_id"]
                assert not broker.resolve(aid, decision="allow_category_session")["ok"]
                assert broker.list_pending() == [approval]
                skill(src, "2.0.0")
                assert broker.resolve(aid, decision=decision)["ok"]
    assert sum(ev["type"] == "approval_required" for ev in events) == 1
    assert target.exists() == (decision == "allow_once")
    assert not registry._PREVIEWS and not broker.list_pending()
    assert events[-1]["tool_calls"][0]["error"] == (decision == "reject")
    if decision == "allow_once":
        assert (target / "SKILL.md").read_text(encoding="utf8") == markdown()
    else:
        assert not (get_bih_home() / "skill-settings.json").exists()
        assert "USER_REJECTED" in events[-1]["tool_calls"][0]["result_preview"]


def test_loopback_skill_links_revoke_on_change_and_disable(workspace, tmp_path, monkeypatch):
    from bi_harness.skills import downloads

    root = skill(get_bih_home() / "skills" / "demo")
    (root / ".env.local").write_text("private")
    for name in ("token.json", "credentials.yaml", "api_key.txt", "id_ecdsa", "prod-access-token.yml"):
        (root / name).write_text("synthetic-secret")
    (root / "token.md").write_text("should not be shared")
    (root / "notes.md").write_text("safe documentation")
    (root / "other").symlink_to(tmp_path / "outside")
    (tmp_path / "outside").write_text("private")
    app = create_app(workspace, auth_token="synthetic-app-token")
    client = TestClient(app, base_url="http://127.0.0.1:47822", client=("127.0.0.1", 5555))
    assert client.post("/api/skills/link", json={"id": "demo"}).status_code == 401
    client.headers.update({"Authorization": "Bearer synthetic-app-token"})
    entry = items(client)[0]
    guest = TestClient(app, base_url="http://127.0.0.1:47822", client=("127.0.0.1", 7777))

    def generate():
        link = post(client, "link", id=entry["id"], project_id="sales")
        assert link["text"] == "下载并安装此Skill " + link["url"]
        assert link["url"].startswith("http://127.0.0.1:47822/skills/demo/")
        assert "synthetic-app-token" not in link["url"]
        return link["url"]

    url = generate()
    with zipfile.ZipFile(io.BytesIO(guest.get(url).content)) as z:
        assert set(z.namelist()) == {
            "demo/SKILL.md",
            "demo/scripts/report.py",
            "demo/notes.md",
        }
    assert guest.get(url.replace("/demo/", "/other/")).status_code == 404
    assert TestClient(app, client=("192.0.2.1", 2222)).get(url).status_code == 404
    preview = post(client, "preview", source=url, project_id="sales", scope="project")
    assert preview["name"] == "demo"
    post(client, "discard", token=preview["token"])
    post(client, "revoke", id=entry["id"])
    assert guest.get(url).status_code == 404

    url = generate()
    skill(root, "2.0")
    assert guest.get(url).status_code == 404
    url = generate()
    client.post("/api/settings/global", json={"external_skills": False})
    assert not SkillManager(workspace).list_skills()
    assert items(client)[0]["configured"] and not items(client)[0]["enabled"]
    client.post("/api/settings/global", json={"external_skills": True})
    assert guest.get(url).status_code == 404

    url = generate()
    post(client, "change", id=entry["id"], scope="user", action="disable")
    post(client, "change", id=entry["id"], scope="user", action="enable")
    assert guest.get(url).status_code == 404
    url = generate()
    now = downloads.time.monotonic()
    monkeypatch.setattr(downloads, "time", SimpleNamespace(monotonic=lambda: now + 601))
    assert guest.get(url).status_code == 404


def test_disable_one_mcp_server_drops_only_its_tools(workspace, monkeypatch):
    from bi_harness.agent import mcp_client as mcp
    from bi_harness.core.global_config import load_mcp_servers
    from bi_harness.core.storage import fingerprint

    client = TestClient(create_app(workspace))
    client.post("/api/settings/global", json={"mcp_client": True})
    config = {name: {"command": name, "enabled": True} for name in ["one", "two"]}
    client.post("/api/mcp/servers", json={"servers": config})
    monkeypatch.setattr(mcp, "_DISCOVERED_TOOLS", {k: [{"name": "example"}] for k in config})
    monkeypatch.setattr(mcp, "_CONFIGS", {k: fingerprint(v) for k, v in load_mcp_servers().items()})
    config["one"]["enabled"] = False
    result = client.post("/api/mcp/servers", json={"servers": config}).json()
    assert list(result["cached_tools"]) == ["two"]
    client.post("/api/settings/global", json={"mcp_client": False})
    assert not mcp.get_cached_mcp_tools() and len(load_mcp_servers()) == 2


def test_legacy_mcp_server_without_enabled_flag_stays_disabled(workspace, monkeypatch):
    from bi_harness.agent import mcp_client as mcp
    from bi_harness.core.global_config import load_mcp_servers

    monkeypatch.setattr(mcp, "_DISCOVERED_TOOLS", {})
    monkeypatch.setattr(mcp, "_CONFIGS", {})
    registry_path = get_bih_home() / "mcp.json"
    registry_path.write_text(
        json.dumps(
            {
                "mcpServers": {
                    "legacy": {
                        "command": "legacy-mcp",
                        "args": ["--stdio"],
                        "env": {"TOKEN": "test-only"},
                    }
                }
            }
        ),
        encoding="utf-8",
    )
    assert load_mcp_servers()["legacy"]["enabled"] is False

    client = TestClient(create_app(workspace))
    client.post("/api/settings/global", json={"mcp_client": True})
    assert client.get("/api/mcp/servers").json()["cached_tools"] == {}

    saved = client.post(
        "/api/mcp/servers",
        json={
            "servers": {
                "legacy": {
                    "command": "legacy-mcp",
                    "args": ["--stdio"],
                    "env": {"TOKEN": "test-only"},
                }
            }
        },
    )
    assert saved.is_success
    assert saved.json()["servers"]["legacy"]["enabled"] is False
    assert load_mcp_servers()["legacy"]["enabled"] is False
