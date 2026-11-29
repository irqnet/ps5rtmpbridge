"""Small async client for the ps5rtmpbridge REST API."""

from __future__ import annotations

import asyncio
from typing import Any

import aiohttp
from yarl import URL

DEFAULT_TIMEOUT = 15
# /api/wake waits until the console has booted (up to 90 s on the bridge side)
LONG_TIMEOUT = 120


class BridgeError(Exception):
    """The bridge rejected a request."""


class CannotConnect(BridgeError):
    """The bridge could not be reached."""


class InvalidAuth(BridgeError):
    """The bridge refused our credentials."""


class BridgeClient:
    """Talks to one ps5rtmpbridge instance.

    Authentication, in order of preference:
      * ``api_token``: sent as ``Authorization: Bearer <token>`` (server env ``API_TOKEN``)
      * ``password``:  logs in via ``/api/login`` (server env ``APP_PASSWORD``) and keeps
                       the session cookie, logging in again when it expires
    """

    def __init__(
        self,
        session: aiohttp.ClientSession,
        host: str,
        port: int,
        *,
        ssl: bool = False,
        api_token: str | None = None,
        password: str | None = None,
    ) -> None:
        self._session = session
        self.base_url = URL.build(scheme="https" if ssl else "http", host=host, port=port)
        self._token = api_token or None
        self._password = password or None
        self._login_lock = asyncio.Lock()

    async def _raw(self, method: str, path: str, *, json: Any = None, timeout: float = DEFAULT_TIMEOUT) -> tuple[int, Any]:
        headers = {"Accept": "application/json"}
        if method != "GET" and json is None:
            json = {}  # Fastify answers 415 to a body-less POST without a JSON content type
        if self._token:
            headers["Authorization"] = f"Bearer {self._token}"
        try:
            async with self._session.request(
                method,
                self.base_url.with_path(path),
                json=json,
                headers=headers,
                timeout=aiohttp.ClientTimeout(total=timeout),
            ) as resp:
                try:
                    body = await resp.json(content_type=None)
                except ValueError:
                    body = None
                return resp.status, body
        except (aiohttp.ClientError, TimeoutError) as err:
            raise CannotConnect(f"{type(err).__name__}: {err}" if str(err) else type(err).__name__) from err

    async def _login(self) -> None:
        async with self._login_lock:
            status, body = await self._raw("POST", "/api/login", json={"password": self._password})
            if status == 401 or status == 400:
                raise InvalidAuth(_error(body, "login failed"))
            if status >= 300:
                raise BridgeError(_error(body, f"login failed (HTTP {status})"))

    async def request(self, method: str, path: str, *, json: Any = None, timeout: float = DEFAULT_TIMEOUT) -> Any:
        """Send an authenticated request and return the decoded JSON body."""
        status, body = await self._raw(method, path, json=json, timeout=timeout)
        if status == 401 and self._password:
            await self._login()
            status, body = await self._raw(method, path, json=json, timeout=timeout)
        if status == 401:
            raise InvalidAuth(_error(body, "unauthorized"))
        if status >= 300:
            raise BridgeError(_error(body, f"HTTP {status}"))
        return body

    # -- read ---------------------------------------------------------------

    async def health(self) -> dict[str, Any]:
        """Public endpoint, works without credentials."""
        status, body = await self._raw("GET", "/api/health")
        if status != 200 or not isinstance(body, dict):
            raise CannotConnect(f"unexpected answer from /api/health (HTTP {status})")
        return body

    async def session_info(self) -> dict[str, Any]:
        """Which auth modes the bridge has enabled (public endpoint)."""
        status, body = await self._raw("GET", "/api/session")
        return body if status == 200 and isinstance(body, dict) else {}

    async def status(self) -> dict[str, Any]:
        body = await self.request("GET", "/api/status")
        if not isinstance(body, dict) or "state" not in body:
            raise BridgeError("unexpected answer from /api/status")
        return body

    # -- control ------------------------------------------------------------

    async def wake(self) -> Any:
        return await self.request("POST", "/api/wake", timeout=LONG_TIMEOUT)

    async def start(self) -> Any:
        return await self.request("POST", "/api/stream/start", timeout=LONG_TIMEOUT)

    async def stop(self) -> Any:
        return await self.request("POST", "/api/stream/stop", timeout=30)

    async def restart(self) -> Any:
        return await self.request("POST", "/api/stream/restart", timeout=LONG_TIMEOUT)

    async def restart_output(self) -> Any:
        return await self.request("POST", "/api/stream/restart-output")


def _error(body: Any, default: str) -> str:
    if isinstance(body, dict) and isinstance(body.get("error"), str):
        return body["error"]
    return default
