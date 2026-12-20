"""Private worker controls behind each service's own token check."""

import asyncio
from typing import Protocol

from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send


class DeviceOwner(Protocol):
    @property
    def busy(self) -> bool: ...

    @property
    def has_devices(self) -> bool: ...

    async def release_devices(self) -> None: ...


class ServiceLifecycle:
    """Account for the whole ASGI response, including streams and file transfers."""

    def __init__(self, app: ASGIApp, owners: tuple[DeviceOwner, ...]):
        self.app = app
        self.owners = owners
        self.active = 0
        self.releasing = False

    def status(self):
        return {
            "busy": self.releasing or self.active > 0 or any(owner.busy for owner in self.owners),
            "live": any(owner.has_devices for owner in self.owners),
        }

    async def control(self, request: Request) -> JSONResponse:
        if request.headers.get("x-yy-control") != "1":
            return JSONResponse({}, 403)
        if request.method == "GET":
            return JSONResponse(self.status())
        if request.method != "POST":
            return JSONResponse({}, 405)
        try:
            body = await request.json()
        except ValueError:
            return JSONResponse({}, 422)
        if not isinstance(body, dict) or set(body) != {"confirmLive"} or type(body["confirmLive"]) is not bool:
            return JSONResponse({}, 422)

        # The browser can disappear before a submitted Orca operation ends.
        # Check shielded work too, and block new traffic throughout revocation.
        state = self.status()
        if state["busy"] or state["live"] and not body["confirmLive"]:
            return JSONResponse(state, 409)
        if not state["live"]:
            return JSONResponse(state)
        self.releasing = True
        try:
            results = await asyncio.gather(
                *(owner.release_devices() for owner in self.owners if owner.has_devices),
                return_exceptions=True,
            )
        finally:
            self.releasing = False
        # A failed revoke must leave the worker alive so the user can retry.
        state = self.status()
        failed = any(isinstance(result, BaseException) for result in results)
        return JSONResponse(state, 409 if failed or state["live"] or state["busy"] else 200)

    async def __call__(self, scope: Scope, receive: Receive, send: Send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        if scope["path"] == "/_yy/service":
            response = await self.control(Request(scope, receive))
            response.headers["Cache-Control"] = "no-store"
            return await response(scope, receive, send)
        if self.releasing:
            return await JSONResponse({"detail": "正在断开实时连接，请稍后再试。"}, 409)(scope, receive, send)
        self.active += 1
        try:
            await self.app(scope, receive, send)
        finally:
            self.active -= 1
