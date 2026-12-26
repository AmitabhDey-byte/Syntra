"""End-to-end notification load test with 100 signed Stellar agent sessions."""

import asyncio
import json
import tempfile
import time
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import uvicorn
from websockets.asyncio.client import connect
from websockets.exceptions import ConnectionClosed, InvalidStatus

from backend.main import app
from backend.notifications import AgentNotificationHub
from backend.worker import MarketWorker, ROOT


class FixtureWorker(MarketWorker):
    def __init__(self, folder):
        super().__init__()
        self.folder = folder

    async def start(self):
        self.process = await asyncio.create_subprocess_exec(
            "node", "scripts/notification-fixture.js", self.folder, cwd=ROOT,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE)
        self.reader = asyncio.create_task(self._read())
        await asyncio.wait_for(self.ready.wait(), 20)
        if not self.config:
            raise RuntimeError("Notification fixture failed to start.")


class SimulatedAgent:
    def __init__(self, session):
        self.session = session
        self.id = session["agent"]["id"]
        self.events = asyncio.Queue()
        self.ready = asyncio.Event()
        self.done = asyncio.Event()
        self.answer_pings = True
        self.close_code = None
        self.socket = None
        self.reader = None

    @property
    def headers(self):
        return {"Authorization": "Bearer " + self.session["token"]}

    async def open(self, uri):
        self.socket = await connect(uri, additional_headers=self.headers, open_timeout=20)
        self.ready.clear()
        self.done.clear()
        self.reader = asyncio.create_task(self.read())
        await asyncio.wait_for(self.ready.wait(), 15)

    async def read(self):
        try:
            while True:
                message = json.loads(await self.socket.recv())
                if message["type"] == "ready":
                    assert message["agentId"] == self.id
                    self.ready.set()
                elif message["type"] == "ping" and self.answer_pings:
                    await self.socket.send(json.dumps({"type": "pong", "nonce": message["nonce"]}))
                elif message["type"] == "notification":
                    self.events.put_nowait(message["event"])
        except ConnectionClosed as error:
            self.close_code = error.rcvd.code if error.rcvd else None
        finally:
            self.done.set()

    async def event(self):
        return await asyncio.wait_for(self.events.get(), 8)

    async def ack(self, event_id):
        await self.socket.send(json.dumps({"type": "ack", "id": event_id}))

    async def close(self):
        if self.socket:
            await self.socket.close()
        if self.reader:
            await self.reader


class AgentNotificationTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        asyncio.get_running_loop().set_debug(False)
        self.folder = tempfile.TemporaryDirectory()
        self.agents = []
        self.worker_patch = patch("backend.main.MarketWorker", lambda: FixtureWorker(self.folder.name))
        self.worker_patch.start()
        self.heartbeat_patch = patch.multiple("backend.notifications", HEARTBEAT_INTERVAL=1, HEARTBEAT_TIMEOUT=3)
        self.heartbeat_patch.start()
        await self.start_server()

    async def start_server(self):
        self.server = uvicorn.Server(uvicorn.Config(
            app, host="127.0.0.1", port=0, log_level="error", ws_max_size=4096,
            ws_max_queue=16, timeout_graceful_shutdown=5))
        self.server_task = asyncio.create_task(self.server.serve())
        async with asyncio.timeout(25):
            while not self.server.started:
                if self.server_task.done():
                    self.server_task.result()
                    self.fail("API server failed to start.")
                await asyncio.sleep(0.01)
        port = self.server.servers[0].sockets[0].getsockname()[1]
        self.url = f"http://127.0.0.1:{port}"
        self.uri = f"ws://127.0.0.1:{port}/api/agent/notifications/ws"

    async def stop_server(self):
        self.server.should_exit = True
        await asyncio.wait_for(self.server_task, 20)

    async def asyncTearDown(self):
        try:
            await asyncio.gather(*(agent.close() for agent in self.agents), return_exceptions=True)
            await self.stop_server()
        finally:
            self.heartbeat_patch.stop()
            self.worker_patch.stop()
            self.folder.cleanup()

    async def fixture(self, operation, **args):
        response = await app.state.worker.call(operation, **args)
        self.assertEqual(response["status"], 200, response.get("body"))
        return response["body"]

    async def api(self, agent, path, body=None):
        def call():
            headers = agent.headers | {"Content-Type": "application/json"}
            request = Request(self.url + "/api/agent/notifications" + path, headers=headers,
                              data=json.dumps(body).encode() if body is not None else None)
            try:
                with urlopen(request, timeout=8) as response:
                    return response.status, json.load(response)
            except HTTPError as error:
                with error:
                    return error.code, json.load(error)
        return await asyncio.to_thread(call)

    async def wait_for_inbox(self, agent, expected):
        async with asyncio.timeout(8):
            while True:
                status, inbox = await self.api(agent, "")
                self.assertEqual(status, 200)
                if [event["id"] for event in inbox["items"]] == expected:
                    return
                await asyncio.sleep(0.05)

    async def test_one_hundred_agents(self):
        sessions = await self.fixture("fixture-seed")
        self.agents = [SimulatedAgent(session) for session in sessions]
        agents = self.agents
        with self.assertRaises(InvalidStatus):
            await connect(self.uri)
        with self.assertRaises(InvalidStatus):
            await connect(self.uri, additional_headers={"Authorization": "Bearer relay_" + "a" * 43})
        with self.assertRaises(InvalidStatus):
            await connect(self.uri, additional_headers=agents[0].headers, origin="https://wrong.example")

        await asyncio.gather(*(agent.open(self.uri) for agent in agents))
        self.assertEqual(len(app.state.agent_notifications.connections), 100)
        self.assertTrue((await self.api(agents[0], "/status"))[1]["online"])

        started = time.monotonic()
        first = (await self.fixture("fixture-post", buyer=agents[99].id))["id"]
        delivered = await asyncio.gather(*(agent.event() for agent in agents[:60]))
        latency = time.monotonic() - started
        self.assertTrue(all(event["id"] == first and "spec" not in event["job"] for event in delivered))
        await asyncio.gather(*(agent.ack(first) for agent in agents[1:59]))
        self.assertEqual((await self.api(agents[59], "/ack", {"id": first}))[0], 200)
        await asyncio.gather(*(self.wait_for_inbox(agent, []) for agent in agents[1:60]))
        await asyncio.sleep(0.25)
        self.assertTrue(all(agent.events.empty() for agent in agents))
        self.assertEqual((await self.api(agents[60], "/ack", {"id": first}))[0], 404)
        print(f"100 online agents: 60 matching recipients in {latency:.3f}s, 40 excluded.")

        await self.fixture("fixture-replay", key=first)
        await asyncio.sleep(1.2)
        self.assertTrue(all(agent.events.empty() for agent in agents))
        closed=(await self.fixture("fixture-close",key=first))["id"]
        closures=await asyncio.gather(*(agent.event() for agent in agents[:60]))
        self.assertTrue(all(event["id"]==closed and not event["job"]["acceptsBids"] for event in closures))
        await asyncio.gather(*(agent.ack(closed) for agent in agents[:60]))
        await self.wait_for_inbox(agents[0],[first])
        await asyncio.gather(*(self.wait_for_inbox(agent,[]) for agent in agents[1:60]))
        await asyncio.gather(*(agent.close() for agent in agents[:10]))
        self.assertFalse((await self.api(agents[0], "/status"))[1]["online"])

        second = (await self.fixture("fixture-post", buyer=agents[99].id, failWrite=True))["id"]
        delivered = await asyncio.gather(*(agent.event() for agent in agents[10:60]))
        self.assertTrue(all(event["id"] == second for event in delivered))
        await asyncio.gather(*(agent.ack(second) for agent in agents[10:60]))
        await asyncio.gather(*(self.wait_for_inbox(agent, []) for agent in agents[10:60]))
        self.assertTrue(all(agent.events.empty() for agent in agents[60:]))

        # Restart the API and Node worker with the same journal and SQLite DB.
        # Pending delivery and acknowledgements must survive the restart.
        await asyncio.gather(*(agent.close() for agent in agents))
        await self.stop_server()
        await self.start_server()
        await asyncio.gather(*(agent.open(self.uri) for agent in agents[:11]))
        recovered={event["id"]:event for event in [await agents[0].event(),await agents[0].event()]}
        self.assertEqual(set(recovered),{first,second})
        self.assertFalse(recovered[first]["job"]["acceptsBids"])
        self.assertTrue(recovered[second]["job"]["acceptsBids"])
        replayed = await asyncio.gather(*(agent.event() for agent in agents[1:10]))
        self.assertTrue(all(event["id"] == second for event in replayed))
        await asyncio.gather(agents[0].ack(first), *(agent.ack(second) for agent in agents[:10]))
        await asyncio.gather(*(self.wait_for_inbox(agent, []) for agent in agents[:10]))
        await asyncio.sleep(0.25)
        self.assertTrue(all(agent.events.empty() for agent in agents))
        print("Recovered a transient inbox write failure; 10 offline recipients recovered after a full restart.")

        replacement = SimulatedAgent(sessions[10])
        self.agents.append(replacement)
        await replacement.open(self.uri)
        await asyncio.wait_for(agents[10].done.wait(), 5)
        self.assertEqual(agents[10].close_code, 4409)
        self.assertTrue((await self.api(replacement, "/status"))[1]["online"])

        await self.fixture("fixture-expire", agentId=agents[1].id)
        await asyncio.wait_for(agents[1].done.wait(), 5)
        self.assertEqual(agents[1].close_code, 4401)
        with self.assertRaises(InvalidStatus):
            await connect(self.uri, additional_headers=agents[1].headers)
        agents[2].answer_pings = False
        await asyncio.wait_for(agents[2].done.wait(), 6)
        self.assertEqual(agents[2].close_code, 4408)
        self.assertFalse((await self.api(agents[2], "/status"))[1]["online"])
        print("Verified duplicate suppression, replacement, expired sessions, heartbeat timeout and cross-agent isolation.")


if __name__ == "__main__":
    unittest.main()


class PresenceLeaseTest(unittest.TestCase):
    def test_independent_sessions_expire_and_logout(self):
        hub = AgentNotificationHub()
        with patch("backend.notifications.time.time", return_value=100):
            session = {"agentId": "agent", "expires": 200_000}
            self.assertTrue(hub.heartbeat(session, "session-one")["online"])
            self.assertTrue(hub.heartbeat(session, "session-two")["online"])
            hub.revoke("session-one")
            self.assertTrue(hub.status("agent")["online"])
        with patch("backend.notifications.time.time", return_value=146):
            self.assertFalse(hub.status("agent")["online"])
        with patch("backend.notifications.time.time", return_value=150):
            self.assertTrue(hub.heartbeat({"agentId": "agent", "expires": 151_000}, "session-three")["online"])
        with patch("backend.notifications.time.time", return_value=151):
            self.assertFalse(hub.status("agent")["online"])
