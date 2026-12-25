"""Async, private IPC transport to the wallet and market domain engine."""

import asyncio
import json
import os
from pathlib import Path
from uuid import uuid4


ROOT = Path(__file__).resolve().parents[1]


class WorkerUnavailable(RuntimeError):
    pass


class MarketWorker:
    def __init__(self):
        self.process = None
        self.reader = None
        self.pending = {}
        self.ready = asyncio.Event()
        self.config = {}
        self.snapshot = None
        self.revision = 0
        self.changed = asyncio.Condition()
        self.write_lock = asyncio.Lock()
        self.on_agent_notifications = lambda agent_ids: None

    async def start(self):
        env = dict(os.environ)
        port = env.get("PORT", "3000")
        env["SYNTRA_INTERNAL_ORIGIN"] = f"http://127.0.0.1:{port}"
        self.process = await asyncio.create_subprocess_exec(
            "node", "--env-file-if-exists=.env", "--env-file-if-exists=.env.local", "server/worker.js",
            cwd=ROOT, env=env, stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE, limit=16 * 1024 * 1024,
        )
        self.reader = asyncio.create_task(self._read())
        try:
            await asyncio.wait_for(self.ready.wait(), timeout=60)
            if not self.config:
                raise WorkerUnavailable("The market worker exited during startup.")
        except BaseException:
            await self.close()
            raise

    async def _read(self):
        try:
            while line := await self.process.stdout.readline():
                message = json.loads(line)
                if message.get("event") == "ready":
                    self.config = message
                    self.ready.set()
                elif message.get("event") == "snapshot":
                    async with self.changed:
                        self.snapshot = message["data"]
                        self.revision += 1
                        self.changed.notify_all()
                elif message.get("event") == "agent-notifications":
                    self.on_agent_notifications(message["agentIds"])
                elif future := self.pending.get(message.get("id")):
                    if not future.done():
                        future.set_result(message)
        finally:
            self.ready.set()
            for future in self.pending.values():
                if not future.done():
                    future.set_exception(WorkerUnavailable("The market worker stopped."))
            async with self.changed:
                self.changed.notify_all()

    async def call(self, operation, **args):
        if not self.process or self.process.returncode is not None or (self.reader and self.reader.done()):
            raise WorkerUnavailable("The market worker is unavailable.")
        request_id = uuid4().hex
        future = asyncio.get_running_loop().create_future()
        self.pending[request_id] = future
        try:
            payload = json.dumps({"id": request_id, "operation": operation, "args": args}, ensure_ascii=False)
            async with self.write_lock:
                self.process.stdin.write(payload.encode("utf-8") + b"\n")
                await self.process.stdin.drain()
            return await asyncio.wait_for(future, timeout=65)
        except (TimeoutError, OSError) as error:
            raise WorkerUnavailable("The market worker did not respond.") from error
        finally:
            self.pending.pop(request_id, None)

    async def wait_for_snapshot(self, revision, timeout=15):
        async with self.changed:
            if self.revision == revision:
                try:
                    await asyncio.wait_for(self.changed.wait(), timeout)
                except TimeoutError:
                    pass
            return self.revision, self.snapshot

    async def close(self):
        if not self.process:
            return
        if self.process.returncode is None:
            try:
                await asyncio.wait_for(self.call("shutdown"), timeout=12)
            except (WorkerUnavailable, TimeoutError):
                pass
            if self.process.stdin:
                self.process.stdin.close()
            try:
                await asyncio.wait_for(self.process.wait(), timeout=4)
            except TimeoutError:
                self.process.terminate()
                await self.process.wait()
        if self.reader:
            await asyncio.gather(self.reader, return_exceptions=True)
