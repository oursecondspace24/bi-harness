"""Noninteractive project command; cancellation terminates the launched process group."""

import asyncio
import os
import signal
import tempfile

from bi_harness.core.env import sanitized_subprocess_env


async def run(root, command):
    with tempfile.TemporaryFile() as out:
        proc = await asyncio.create_subprocess_shell(
            command,
            cwd=root,
            env=sanitized_subprocess_env(),
            stdin=asyncio.subprocess.DEVNULL,
            stdout=out,
            stderr=asyncio.subprocess.STDOUT,
            start_new_session=os.name != "nt",
        )
        try:
            await asyncio.wait_for(proc.wait(), 120)
        except (TimeoutError, asyncio.CancelledError) as exc:
            if proc.returncode is None:
                if os.name == "nt":
                    stop = await asyncio.create_subprocess_exec("taskkill", "/PID", str(proc.pid), "/T", "/F")
                    await stop.wait()
                else:
                    try:
                        os.killpg(proc.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                await proc.wait()
            if isinstance(exc, asyncio.CancelledError):
                raise
            return {"error": True, "message": "命令超时"}
        size = out.tell()
        out.seek(max(0, size - 32000))
        return {
            "exit_code": proc.returncode,
            "error": bool(proc.returncode),
            "truncated": size > 32000,
            "output": out.read().decode("utf8", "replace"),
        }
