"""Exercise real enabled skills, including the system prompt sent for an inline skill."""

import json

import httpx
import pytest

from bi_harness.agent import llm_config, runner
from bi_harness.agent.job_manager import parse_slash_command
from bi_harness.agent.slash import selected_skills
from bi_harness.skills import registry
from bi_harness.skills.manager import SkillManager


def test_only_explicit_skill_tokens_in_prose_load(isolated_workspace):
    ws = isolated_workspace
    p = ws.init_project("sales")
    sm = SkillManager(ws, p)
    message = (
        "/gap.csv /gap/data /tmp/数据/gap C:/gap https://示例/gap https://example.com?/gap file:/gap user@gap "
        "`示例 /gap /plan`\n```sh\n/gap\n/goal\n```\n/disabled"
    )
    assert list(selected_skills(message, sm)) == []
    assert parse_slash_command(message) == ("normal", message)
    assert list(selected_skills(message + "\n对比/gap。", sm)) == ["gap"]
    assert list(selected_skills("/gap /trend /gap. /plan", sm)) == ["gap", "trend"]


@pytest.mark.asyncio
async def test_inline_skills_reach_model_once_and_recheck_enabled_state(isolated_workspace, monkeypatch):
    ws = isolated_workspace
    p = ws.init_project("sales")
    local = p.local_skills_dir / "销量.v2"
    local.mkdir(parents=True)
    (local / "SKILL.md").write_text("# 本地技能\n仅本项目使用此核对规则。", encoding="utf-8")
    sm = SkillManager(ws, p)
    gap = sm.load_skill("gap")["skill_md"]
    custom = sm.load_skill("销量.v2")["skill_md"]
    skill = next(s for s in sm.list_skills() if s["name"] == "销量.v2")
    llm_config.save_llm_settings(
        ws,
        {"protocol": "anthropic", "base_url": "http://local.test", "model": "synthetic", "api_key": "test-only"},
    )
    requests = []

    def respond(req):
        requests.append(json.loads(req.content))
        return httpx.Response(200, json={"content": [{"type": "text", "text": "已比较"}]})

    client = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: client(transport=httpx.MockTransport(respond)))
    mode, message = parse_slash_command("先 /plan 核对 /销量.v2，再比较实际和预算 /gap /gap")
    assert mode == "plan"
    for enabled in (True, False):
        if not enabled:
            registry.change(ws, p, skill["id"], "disable", "project")
        events = [e async for e in runner.run_agent_turn_stream(ws, p, user_message=message, command_mode=mode)]
        assert events[-1]["status"] == "ok"
        system = requests[-1]["system"]
        assert system.count(gap) == 1
        assert system.count(custom) == int(enabled)
        assert "先 核对 /销量.v2，再比较实际和预算 /gap /gap" in str(requests[-1]["messages"])
