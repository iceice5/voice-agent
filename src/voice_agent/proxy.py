"""浏览器 <-> OpenAI Realtime API 的 WebSocket 代理。

浏览器只拿到本服务的 WebSocket 地址，API Key 始终留在服务端。
代理只放行一组固定的客户端事件，并过滤掉所有文本/转写事件，
保证这是一个纯语音、无文字的对话应用。
"""

from __future__ import annotations

import asyncio
import json
import logging
from typing import TYPE_CHECKING, Any

from fastapi import WebSocket
from openai import AsyncOpenAI
from starlette.websockets import WebSocketDisconnect, WebSocketState
from websockets.exceptions import ConnectionClosed, InvalidStatus

from .config import Settings

if TYPE_CHECKING:
    from openai.resources.realtime.realtime import AsyncRealtimeConnection

log = logging.getLogger(__name__)

# 浏览器允许发送的事件（其余一律丢弃，避免客户端改写会话配置）。
ALLOWED_CLIENT_EVENTS = frozenset(
    {
        "input_audio_buffer.append",
        "input_audio_buffer.clear",
        "conversation.item.truncate",
        "response.cancel",
    }
)

# 单条音频消息的上限（base64 字符数）。正常分片约 3KB。
MAX_AUDIO_BASE64_CHARS = 500_000


class UpstreamClosed(Exception):
    """上游 Realtime 连接被关闭。"""

    def __init__(self, code: int, reason: str = "") -> None:
        self.code = code
        self.reason = reason
        message = f"上游连接已断开（{code}）"
        if reason:
            message += f"：{reason}"
        elif code == 1000:
            message += "。若刚连接就断开，通常是会话配置不被上游接受，请查看服务端的“上游错误”日志"
        super().__init__(message)


def _turn_detection(settings: Settings) -> dict[str, Any]:
    detection: dict[str, Any] = {
        "type": "server_vad",
        "create_response": True,
        "interrupt_response": True,
    }
    if settings.vad_threshold is not None:
        detection["threshold"] = settings.vad_threshold
    return detection


def build_session_update(settings: Settings) -> dict[str, Any]:
    """首次 session.update：纯语音输出、服务端 VAD、24kHz PCM、不启用转写。

    ``voice`` 只有在显式配置时才发送：音色名称由各家服务自定义
    （例如 OpenAI 的 marin 在 Boson 上不存在），不传则使用上游默认音色。
    """
    if settings.api_schema == "beta":
        # 兼容仍在使用 beta 版会话结构的第三方 Realtime 服务。
        session: dict[str, Any] = {
            "modalities": ["audio"],
            "instructions": settings.instructions,
            "input_audio_format": "pcm16",
            "output_audio_format": "pcm16",
            "turn_detection": _turn_detection(settings),
        }
        if settings.voice:
            session["voice"] = settings.voice
        return {"type": "session.update", "session": session}

    audio_output: dict[str, Any] = {
        "format": {"type": "audio/pcm", "rate": 24000},
    }
    if settings.voice:
        audio_output["voice"] = settings.voice

    return {
        "type": "session.update",
        "session": {
            "type": "realtime",
            "instructions": settings.instructions,
            "output_modalities": ["audio"],
            "audio": {
                "input": {
                    "format": {"type": "audio/pcm", "rate": 24000},
                    "turn_detection": _turn_detection(settings),
                },
                "output": audio_output,
            },
        },
    }


def is_text_event(event_type: str) -> bool:
    """文本 / 转写类事件：不应出现在纯语音应用里。"""
    if "transcript" in event_type:
        return True
    return event_type.startswith(("response.text.", "response.output_text."))


def friendly_error(exc: BaseException) -> str:
    from openai import APIConnectionError, AuthenticationError

    if isinstance(exc, InvalidStatus):
        status = exc.response.status_code
        if status in (401, 403):
            return f"上游拒绝了连接（HTTP {status}），请检查 OPENAI_API_KEY"
        if status == 404:
            return "上游地址不存在（HTTP 404），请检查 OPENAI_BASE_URL"
        return f"上游拒绝了 WebSocket 连接（HTTP {status}）"
    if isinstance(exc, AuthenticationError):
        return "上游鉴权失败，请检查 OPENAI_API_KEY"
    if isinstance(exc, (APIConnectionError, OSError, TimeoutError)):
        return "无法连接上游服务，请检查网络和 OPENAI_BASE_URL"
    if isinstance(exc, ConnectionClosed):
        return "上游关闭了连接，请检查模型名、API Key 与账户额度"
    return "连接上游服务失败，请查看服务端日志"


class RealtimeProxy:
    def __init__(self, client: AsyncOpenAI, settings: Settings) -> None:
        self._client = client
        self._settings = settings

    async def handle(self, websocket: WebSocket) -> None:
        await websocket.accept()
        try:
            # SDK 在 max_size=None 时默认关闭 permessage-deflate；
            # 部分兼容服务（如 Boson）在开启压缩时音频分片到达更连续。
            async with self._client.realtime.connect(
                model=self._settings.model,
                websocket_connection_options={"compression": "deflate"},
            ) as upstream:
                log.info("上游 Realtime 会话已建立 (model=%s)", self._settings.model)
                await upstream.send_raw(
                    json.dumps(build_session_update(self._settings), ensure_ascii=False)
                )
                await self._send_json(websocket, {"type": "proxy.ready"})
                await self._run_pumps(websocket, upstream)
        except WebSocketDisconnect:
            log.info("浏览器断开连接")
        except UpstreamClosed as exc:
            log.warning("%s", exc)
            await self._send_json(websocket, {"type": "proxy.error", "message": str(exc)})
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            message = friendly_error(exc)
            log.warning(
                "Realtime 代理异常: %s", message, exc_info=log.isEnabledFor(logging.DEBUG)
            )
            await self._send_json(websocket, {"type": "proxy.error", "message": message})
        finally:
            if websocket.client_state == WebSocketState.CONNECTED:
                try:
                    await websocket.close()
                except (RuntimeError, WebSocketDisconnect):
                    pass

    async def _run_pumps(
        self, websocket: WebSocket, upstream: AsyncRealtimeConnection
    ) -> None:
        tasks = {
            asyncio.create_task(
                self._browser_to_upstream(websocket, upstream), name="browser->upstream"
            ),
            asyncio.create_task(
                self._upstream_to_browser(websocket, upstream), name="upstream->browser"
            ),
        }
        try:
            done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        finally:
            for task in tasks:
                if not task.done():
                    task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)

        for task in done:
            exc = task.exception()
            if exc is not None:
                raise exc

    async def _browser_to_upstream(
        self, websocket: WebSocket, upstream: AsyncRealtimeConnection
    ) -> None:
        while True:
            message = await websocket.receive()
            if message["type"] == "websocket.disconnect":
                return
            text = message.get("text")
            if text is None:
                continue

            try:
                event = json.loads(text)
            except json.JSONDecodeError:
                continue
            if not isinstance(event, dict):
                continue

            event_type = event.get("type")
            if event_type not in ALLOWED_CLIENT_EVENTS:
                log.debug("丢弃客户端事件: %r", event_type)
                continue
            if event_type == "input_audio_buffer.append":
                audio = event.get("audio")
                if not isinstance(audio, str) or len(audio) > MAX_AUDIO_BASE64_CHARS:
                    log.debug("丢弃非法音频消息")
                    continue

            try:
                await upstream.send_raw(text)
            except ConnectionClosed as exc:
                raise self._closed_error(exc) from exc

    async def _upstream_to_browser(
        self, websocket: WebSocket, upstream: AsyncRealtimeConnection
    ) -> None:
        while True:
            try:
                raw = await upstream.recv_bytes()
            except ConnectionClosed as exc:
                raise self._closed_error(exc) from exc

            try:
                text = raw.decode("utf-8")
                event = json.loads(text)
            except (UnicodeDecodeError, json.JSONDecodeError):
                continue

            event_type = event.get("type") if isinstance(event, dict) else None
            if event_type == "error" and isinstance(event, dict):
                error = event.get("error")
                if not isinstance(error, dict):
                    error = {}
                log.warning(
                    "上游错误: type=%s code=%s message=%s",
                    error.get("type", "-"),
                    error.get("code", "-"),
                    error.get("message", "-"),
                )
            if isinstance(event_type, str) and is_text_event(event_type):
                continue

            try:
                await websocket.send_text(text)
            except (RuntimeError, WebSocketDisconnect, OSError):
                return

    async def _send_json(self, websocket: WebSocket, payload: dict[str, Any]) -> None:
        if websocket.client_state != WebSocketState.CONNECTED:
            return
        try:
            await websocket.send_json(payload)
        except (RuntimeError, WebSocketDisconnect, OSError):
            pass

    @staticmethod
    def _closed_error(exc: ConnectionClosed) -> UpstreamClosed:
        frame = exc.rcvd
        if frame is None:
            return UpstreamClosed(1006)
        return UpstreamClosed(frame.code, frame.reason or "")
