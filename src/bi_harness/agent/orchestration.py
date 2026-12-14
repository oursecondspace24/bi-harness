"""API-only planner / worker handoffs; only the parent may publish changes."""

from __future__ import annotations

import asyncio
import json

from bi_harness.agent.llm_config import catalog, check_effort, model_ref
from bi_harness.core.errors import HarnessError
from bi_harness.core.global_config import load_global_settings


def coordinated(job, meta):
    async def stream(ws, project, **kwargs):
        from bi_harness.agent.runner import run_agent_turn_stream, worker_mode

        cfg = load_global_settings()
        limit = cfg["swarm_limit"]
        parallel = cfg["swarm_concurrency"]
        refs = [p["id"] + "::" + m for p in catalog(ws) for m in p["models"] if m]
        ask = kwargs["on_user_prompt"]
        goal = kwargs["user_message"]
        swarm = kwargs["command_mode"] == "swarm"
        if not refs:
            raise HarnessError("请先配置模型")
        planner = meta["planner"] or refs[0]
        executor = (meta["executor"] if meta["orchestrate"] else "") or planner
        if planner not in refs or executor not in refs:
            raise HarnessError("编排模型不可用，请重新选择")

        async def draft(prompt, ref, history, effort=None):
            token = worker_mode.set(True)
            try:
                opts = {
                    **kwargs,
                    "user_message": prompt,
                    "command_mode": "normal",
                    "history": history,
                    "max_steps": 6,
                    "llm_override": model_ref(ref),
                    "effort": effort or meta["effort"],
                    "image_ids": [],
                }
                async for ev in run_agent_turn_stream(ws, project, **opts):
                    if ev["type"] == "effort_fallback":
                        job.push_event(ev)
                    if ev["type"] == "done":
                        if ev["status"] != "ok":
                            raise HarnessError(ev.get("assistant_message") or "未完成")
                        return ev["assistant_message"], ev.get("usage")
                raise HarnessError("模型未返回结果")
            finally:
                worker_mode.reset(token)

        if not swarm:
            yield {"type": "status", "model": planner, "message": "规划任务和验收条件…"}
            plan, _ = await draft("仅制定可执行计划与验收条件，不要修改文件：" + goal, planner, kwargs["history"])
            if executor.split("::")[0] != planner.split("::")[0]:
                answer = await ask(
                    "plan_approval",
                    {"title": "确认执行服务商", "steps": [executor, "将发送任务、会话上下文及必要项目数据"]},
                )
                if not answer.get("approved"):
                    raise HarnessError("未授权执行服务商")
            for attempt in range(3):
                failure = None
                async for ev in run_agent_turn_stream(
                    ws,
                    project,
                    **{
                        **kwargs,
                        "llm_override": model_ref(executor),
                        "effort": meta["executor_effort"],
                        "user_message": goal + "\n按此计划执行并核验，不重复已完成改动：" + plan,
                    },
                ):
                    # A tool error followed by a successful correction within the same
                    # turn must not replay the whole plan (and already applied writes).
                    calls = ev.get("tool_calls") or []
                    if ev["type"] == "done" and (ev["status"] != "ok" or (calls and calls[-1].get("error"))):
                        failure = ev
                    else:
                        yield ev
                if not failure:
                    return
                calls = failure.get("tool_calls") or []
                if (
                    attempt == 2
                    or not calls
                    or not calls[-1].get("error")
                    or failure["status"] not in ("ok", "stopped_3_strike")
                    or any("USER_REJECTED" in str(t.get("result_preview")) for t in calls)
                ):
                    yield {
                        **failure,
                        "status": "error",
                        "assistant_message": "执行受阻，已暂停。请检查状态后指示下一步。\n"
                        + failure.get("assistant_message", ""),
                    }
                    return
                yield {"type": "status", "message": f"规划模型修订 {attempt + 1}/2", "model": planner}
                evidence = [
                    (t.get("tool"), t.get("error"), t.get("result_preview") if t.get("error") else "")
                    for t in failure["tool_calls"]
                ]
                plan, _ = await draft(
                    f"原任务 {goal}；计划 {plan}；执行证据 {evidence}。仅纠正失败项，禁止扩大范围。", planner, []
                )
                # The previous attempt may already have compacted old context. Start
                # from its checkpoint rather than summarizing the same prefix twice.
                if job.journal:
                    kwargs["history"] = [m for m in job.journal.history() if m.get("job_id") != job.job_id]
            return
        worker = meta["worker"] or executor
        if worker not in refs:
            raise HarnessError("子任务默认模型不可用，请重新选择")
        prompt = f"""将目标拆分为至多 {limit} 个独立只读子任务。严格按用户的自然语言模型分配指示选择 ref；无法匹配填空，未指定默认 {worker}。仅输出 JSON 数组，每项包含 role, task, model 三个字符串。可用 ref: {json.dumps(refs, ensure_ascii=False)}。目标：{goal}"""
        yield {"type": "status", "message": "正在拆分并行任务…", "model": planner}
        raw, _ = await draft(prompt, planner, kwargs["history"])
        try:
            tasks = json.loads(raw[raw.index("[") : raw.rindex("]") + 1])
        except ValueError:
            raise HarnessError("分工格式无效，未启动子任务")

        def valid_tasks(items):
            return (
                isinstance(items, list)
                and 0 < len(items) <= limit
                and all(
                    isinstance(t, dict)
                    and isinstance(t.get("task"), str)
                    and t["task"].strip()
                    and isinstance(t.get("role", ""), str)
                    for t in items
                )
            )

        if not valid_tasks(tasks):
            raise HarnessError("分工无效或超出总量上限")
        for t in tasks:
            if t.get("model") not in refs:
                t["model"] = ""
            t["effort"] = meta["worker_effort"]
        answer = await ask("swarm_plan", {"tasks": tasks, "models": refs, "parallel": parallel})
        if not answer.get("approved"):
            raise HarnessError("已取消分工")
        tasks = answer.get("tasks", tasks)
        if not valid_tasks(tasks) or any(t.get("model") not in refs for t in tasks):
            raise HarnessError("请明确选择每个子任务的模型")
        for t in tasks:
            t["effort"] = check_effort(t.get("effort", meta["worker_effort"]))
        sem = asyncio.Semaphore(parallel)

        async def work(i, t):
            info = {
                "type": "worker",
                "child_id": str(i),
                "worker": t.get("role") or str(i),
                "model": t["model"],
                "effort": t["effort"],
            }
            try:
                async with sem:
                    job.push_event({**info, "state": "running"})
                    text, usage = await draft(
                        f"总目标：{goal}\n独立子任务：{t['task']}。只返回证据、建议及可应用草稿。",
                        t["model"],
                        [],
                        t["effort"],
                    )
                    job.push_event({**info, "state": "done", "usage": usage})
                    return text
            except asyncio.CancelledError:
                job.push_event({**info, "state": "cancelled"})
                raise
            except Exception as exc:
                job.push_event({**info, "state": "failed", "message": str(exc)})
                raise

        results = {}
        pending = list(range(len(tasks)))
        while pending:
            job.workers = {str(i): asyncio.create_task(work(i, tasks[i])) for i in pending}
            try:
                out = await asyncio.gather(*job.workers.values(), return_exceptions=True)
            finally:
                job.workers.clear()
            results.update(zip(pending, out))
            pending = [i for i in pending if isinstance(results[i], Exception)]
            if pending:
                retry = await ask(
                    "plan_approval",
                    {"title": "部分任务失败，重试失败项？", "steps": [str(tasks[i]["task"]) for i in pending]},
                )
                if retry.get("cancelled"):
                    raise asyncio.CancelledError()
                if not retry.get("approved"):
                    break
        if all(isinstance(v, asyncio.CancelledError) for v in results.values()):
            raise asyncio.CancelledError()
        if not any(isinstance(v, str) and v.strip() for v in results.values()):
            raise HarnessError("没有可用的子任务结果，已暂停执行。")
        evidence = [
            {
                "task": tasks[i]["task"],
                "result": v[:10000]
                if isinstance(v, str)
                else "已取消，请勿重试"
                if isinstance(v, asyncio.CancelledError)
                else "未完成",
            }
            for i, v in results.items()
        ]
        parent = stream if meta["orchestrate"] else run_agent_turn_stream
        async for ev in parent(
            ws,
            project,
            **{
                **kwargs,
                "command_mode": "normal",
                "user_message": goal
                + "\n子任务草稿（仅供参考，检查冲突和正确性后统一执行并验证，不自动提交 Git）："
                + json.dumps(evidence, ensure_ascii=False),
            },
        ):
            yield ev

    return stream
