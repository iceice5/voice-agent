from __future__ import annotations

import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import urlsplit

import uvicorn
from fastapi import FastAPI, WebSocket
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from openai import AsyncOpenAI

from .config import Settings
from .proxy import RealtimeProxy

logger = logging.getLogger("voice_agent")

STATIC_DIR = Path(__file__).resolve().parent / "static"
INDEX_FILE = STATIC_DIR / "index.html"


def create_app(settings: Settings) -> FastAPI:
    client = AsyncOpenAI(api_key=settings.api_key, base_url=settings.base_url)
    proxy = RealtimeProxy(client, settings)

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        yield
        await client.close()

    app = FastAPI(
        title="语音助手",
        description="基于 OpenAI Realtime API 的纯语音对话助手",
        lifespan=lifespan,
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
    )

    @app.get("/", include_in_schema=False)
    async def index() -> FileResponse:
        return FileResponse(INDEX_FILE)

    @app.get("/healthz", include_in_schema=False)
    async def healthz() -> dict[str, str]:
        return {"status": "ok"}

    @app.websocket("/realtime")
    async def realtime(websocket: WebSocket) -> None:
        if not _origin_allowed(websocket, settings):
            logger.warning("拒绝跨站 WebSocket 连接: origin=%s", websocket.headers.get("origin"))
            await websocket.close(code=1008)
            return
        await proxy.handle(websocket)

    app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")
    return app


def _origin_allowed(websocket: WebSocket, settings: Settings) -> bool:
    """同源校验，防止任意网页盗用本服务的 API Key 建立 Realtime 会话。"""
    origin = websocket.headers.get("origin")
    if not origin:
        # 非浏览器客户端（如本地脚本）没有 Origin 头。
        return True
    origin = origin.rstrip("/")
    if not settings.allowed_origins:
        host = websocket.headers.get("host", "").strip().lower()
        return bool(host) and urlsplit(origin).netloc.lower() == host
    if "*" in settings.allowed_origins:
        return True
    return origin in settings.allowed_origins


def run() -> None:
    settings = Settings.from_env()
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s  %(levelname)-7s %(name)s: %(message)s",
        datefmt="%H:%M:%S",
    )
    logger.info(
        "语音助手已启动: http://%s:%d  (model=%s, voice=%s)",
        settings.host,
        settings.port,
        settings.model,
        settings.voice or "服务端默认",
    )
    uvicorn.run(create_app(settings), host=settings.host, port=settings.port, log_level="info")


if __name__ == "__main__":
    run()
