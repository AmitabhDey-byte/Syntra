"""Agent-specific WebSocket delivery backed by the market worker's durable inbox."""

import asyncio
import hashlib
import json
import random
import re
import secrets
import time
from contextlib import suppress

from fastapi import WebSocket, WebSocketDisconnect

from .worker import WorkerUnavailable


TOKEN = re.compile(r"Bearer relay_[a-zA-Z0-9_-]{43}")
HEARTBEAT_INTERVAL = 20
HEARTBEAT_TIMEOUT = 45
MAX_IN_FLIGHT = 100


class SocketClosed(Exception):
    def __init__(self, code, reason):
        self.code = code
        self.reason = reason


class AgentConnection:
    def __init__(self, socket, worker, credentials, session):
        self.socket = socket
        self.worker = worker
        self.credentials = credentials
        self.agent_id = session["agentId"]
        self.expires = session["expires"] / 1000
        self.wake = asyncio.Event()
        self.stopped = asyncio.Event()
        self.close_code = 1000
        self.close_reason = ""
        self.sent = set()
        self.fetch_acks = None
        self.last_pong = time.monotonic()
        self.last_heartbeat = time.time()
        self.nonce = None

    def stop(self, code, reason):
        self.close_code = code
        self.close_reason = reason
        self.stopped.set()

    def acknowledged(self, event_id):
        self.sent.discard(event_id)
        if self.fetch_acks is not None:
            self.fetch_acks.add(event_id)
        self.wake.set()

    async def call(self, operation, **args):
        result = await asyncio.wait_for(self.worker.call(operation, **self.credentials, **args), 22)
        if result["status"] == 401:
            raise SocketClosed(4401, "Agent session expired or revoked.")
        if result["status"] >= 500:
            raise SocketClosed(1013, "Notification service temporarily unavailable.")
        return result

    async def send(self, message):
        if self.stopped.is_set():
            raise SocketClosed(self.close_code, self.close_reason)
        if time.time() >= self.expires:
            raise SocketClosed(4401, "Agent session expired.")
        if time.monotonic() - self.last_pong >= HEARTBEAT_TIMEOUT:
            raise SocketClosed(4408, "Heartbeat timed out.")
        try:
            await asyncio.wait_for(self.socket.send_json(message), 5)
        except RuntimeError:
            # The peer may have disconnected after the reader was scheduled
            # but before it receives the disconnect frame.
            raise WebSocketDisconnect(1006) from None

    async def read(self):
        window = time.monotonic()
        messages = 0
        while True:
            frame = await self.socket.receive()
            if frame["type"] == "websocket.disconnect":
                raise WebSocketDisconnect(frame["code"])
            raw = frame.get("text")
            if raw is None or len(raw) > 1024:
                raise SocketClosed(1008, "Invalid notification message.")
            now = time.monotonic()
            if now - window >= 1:
                window, messages = now, 0
            messages += 1
            if messages > 200:
                raise SocketClosed(1008, "Message rate exceeded.")
            try:
                message = json.loads(raw)
            except ValueError:
                raise SocketClosed(1008, "Invalid JSON.") from None
            if not isinstance(message, dict):
                raise SocketClosed(1008, "Invalid notification message.")
            if message.get("type") == "pong":
                if self.nonce is not None and message.get("nonce") == self.nonce:
                    self.last_pong = now
                    self.last_heartbeat = time.time()
                    self.nonce = None
            elif message.get("type") == "ack" and isinstance(message.get("id"), str):
                event_id = message["id"]
                if event_id not in self.sent:
                    continue
                result = await self.call("agent-notifications-ack", body={"id": event_id})
                if result["status"] != 200:
                    raise SocketClosed(1013, "Could not acknowledge notification.")
                self.acknowledged(event_id)
            else:
                raise SocketClosed(1008, "Expected an ack or pong.")

    async def deliver(self):
        await self.send({"type": "ready", "agentId": self.agent_id,
                         "heartbeatIntervalSeconds": HEARTBEAT_INTERVAL,
                         "heartbeatTimeoutSeconds": HEARTBEAT_TIMEOUT,
                         "sessionExpires": int(self.expires * 1000)})
        self.wake.set()
        next_ping = time.monotonic() + random.uniform(0.8, 1) * HEARTBEAT_INTERVAL
        while True:
            now = time.monotonic()
            if time.time() >= self.expires:
                raise SocketClosed(4401, "Agent session expired.")
            if now - self.last_pong >= HEARTBEAT_TIMEOUT:
                raise SocketClosed(4408, "Heartbeat timed out.")
            if now >= next_ping:
                session = await self.call("agent-notifications-auth")
                if session["status"] != 200 or session["body"]["agentId"] != self.agent_id:
                    raise SocketClosed(4401, "Agent session expired or revoked.")
                self.nonce = secrets.token_hex(8)
                await self.send({"type": "ping", "nonce": self.nonce})
                next_ping = time.monotonic() + HEARTBEAT_INTERVAL
                # Also recover a committed inbox write if an IPC wake was lost.
                self.wake.set()
            if self.wake.is_set():
                self.wake.clear()
                if len(self.sent) < MAX_IN_FLIGHT:
                    self.fetch_acks = set()
                    try:
                        result = await self.call("agent-notifications-pending")
                        if result["status"] != 200:
                            raise SocketClosed(1013, "Could not retrieve notification inbox.")
                        for item in result["body"]["items"]:
                            if (item["id"] not in self.sent and item["id"] not in self.fetch_acks
                                    and len(self.sent) < MAX_IN_FLIGHT):
                                self.sent.add(item["id"])
                                await self.send({"type": "notification", "event": item})
                    finally:
                        self.fetch_acks = None
            delay = min(next_ping - time.monotonic(),
                        self.last_pong + HEARTBEAT_TIMEOUT - time.monotonic(),
                        self.expires - time.time())
            with suppress(TimeoutError):
                await asyncio.wait_for(self.wake.wait(), max(0, delay))

    async def run(self):
        tasks = [asyncio.create_task(self.read()), asyncio.create_task(self.deliver()),
                 asyncio.create_task(self.stopped.wait())]
        try:
            done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            for task in done:
                task.result()
        except SocketClosed as error:
            self.stop(error.code, error.reason)
        except (WorkerUnavailable, TimeoutError):
            self.stop(1013, "Notification service temporarily unavailable.")
        except (WebSocketDisconnect, OSError):
            pass
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            with suppress(WebSocketDisconnect, RuntimeError, OSError, TimeoutError):
                await asyncio.wait_for(self.socket.close(self.close_code, self.close_reason), 5)


class AgentNotificationHub:
    def __init__(self):
        self.connections = {}
        self.leases = {}
        self.last_prune = 0
        self.auth_slots = asyncio.Semaphore(32)

    def notify(self, agent_ids):
        for agent_id in agent_ids:
            if connection := self.connections.get(agent_id):
                connection.wake.set()

    def acknowledged(self, agent_id, event_id):
        if connection := self.connections.get(agent_id):
            connection.acknowledged(event_id)

    def prune_leases(self):
        now = time.time()
        self.last_prune = now
        for agent_id, sessions in list(self.leases.items()):
            for key, (last, expires) in list(sessions.items()):
                if now >= min(last + HEARTBEAT_TIMEOUT, expires):
                    del sessions[key]
            if not sessions:
                del self.leases[agent_id]

    def heartbeat(self, session, authorization):
        if time.time() - self.last_prune >= HEARTBEAT_INTERVAL:
            self.prune_leases()
        key = hashlib.sha256(authorization.encode()).digest()
        self.leases.setdefault(session["agentId"], {})[key] = (time.time(), session["expires"] / 1000)
        return self.status(session["agentId"])

    def revoke(self, authorization):
        key = hashlib.sha256(authorization.encode()).digest()
        for sessions in self.leases.values():
            sessions.pop(key, None)
        self.prune_leases()

    def status(self, agent_id):
        connection = self.connections.get(agent_id)
        socket_online = bool(connection and not connection.stopped.is_set()
                             and time.time() < connection.expires
                             and time.monotonic() - connection.last_pong < HEARTBEAT_TIMEOUT)
        now = time.time()
        heartbeats = [last for last, expires in self.leases.get(agent_id, {}).values()
                      if now < min(last + HEARTBEAT_TIMEOUT, expires)]
        if socket_online:
            heartbeats.append(connection.last_heartbeat)
        return {"online": bool(heartbeats), "lastHeartbeat": int(max(heartbeats) * 1000) if heartbeats else None}

    async def connect(self, socket: WebSocket, worker, origin):
        authorization = socket.headers.get("authorization", "")
        if not TOKEN.fullmatch(authorization) or socket.headers.get("origin") not in (None, origin):
            await socket.close(4401)
            return
        credentials = {"headers": {"authorization": authorization}, "origin": origin,
                       "address": socket.client.host if socket.client else "unknown"}
        try:
            async with asyncio.timeout(22):
                async with self.auth_slots:
                    result = await worker.call("agent-notifications-auth", **credentials)
        except (WorkerUnavailable, TimeoutError):
            await socket.close(1013)
            return
        if result["status"] != 200:
            await socket.close(4401 if result["status"] == 401 else 1013)
            return
        await socket.accept()
        connection = AgentConnection(socket, worker, credentials, result["body"])
        if previous := self.connections.get(connection.agent_id):
            previous.stop(4409, "Replaced by a newer agent connection.")
        self.connections[connection.agent_id] = connection
        try:
            await connection.run()
        finally:
            if self.connections.get(connection.agent_id) is connection:
                del self.connections[connection.agent_id]

    def close(self):
        for connection in self.connections.values():
            connection.stop(1001, "Syntra is shutting down.")
