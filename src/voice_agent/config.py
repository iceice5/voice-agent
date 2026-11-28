from __future__ import annotations

import os
from dataclasses import dataclass
from typing import Final

from dotenv import load_dotenv

DEFAULT_MODEL: Final = "gpt-realtime-2.1"
DEFAULT_HOST: Final = "127.0.0.1"
DEFAULT_PORT: Final = 8000

DEFAULT_INSTRUCTIONS: Final = (
    "你是一位亲切、自然的语音助手。像真人聊天一样与用户交流："
    "使用口语化的短句，通常一到三句话即可；不要使用列表、Markdown 或任何书面排版；"
    "除非用户明确要求，否则不要长篇大论。始终使用用户所用的语言回答。"
)


@dataclass(frozen=True, slots=True)
class Settings:
    """应用配置，全部来自环境变量（支持 .env 文件）。"""

    api_key: str
    base_url: str | None
    model: str
    api_schema: str
    voice: str | None
    vad_threshold: float | None
    instructions: str
    host: str
    port: int
    allowed_origins: frozenset[str]

    @classmethod
    def from_env(cls) -> Settings:
        load_dotenv()

        api_key = os.getenv("OPENAI_API_KEY", "").strip()
        if not api_key:
            raise SystemExit(
                "缺少 OPENAI_API_KEY。请设置环境变量，或在项目根目录创建 .env 文件"
                "（可参考 .env.example）。"
            )

        base_url = os.getenv("OPENAI_BASE_URL", "").strip() or None
        model = os.getenv("OPENAI_REALTIME_MODEL", "").strip() or DEFAULT_MODEL

        api_schema = os.getenv("REALTIME_API_SCHEMA", "").strip().lower() or "ga"
        if api_schema not in ("ga", "beta"):
            raise SystemExit("REALTIME_API_SCHEMA 只能是 ga（默认）或 beta。")

        # 音色因服务商而异（OpenAI 的 marin 在 Boson 上不存在），
        # 未显式配置时不发送该字段，由上游使用自己的默认音色。
        voice = os.getenv("REALTIME_VOICE", "").strip() or None

        # VAD 阈值也因服务商而异（OpenAI 默认 0.5，Boson 默认 0.85），
        # 未显式配置时交给上游决定，避免因过低的阈值被回声误触发。
        raw_threshold = os.getenv("REALTIME_VAD_THRESHOLD", "").strip()
        if raw_threshold:
            try:
                vad_threshold = float(raw_threshold)
            except ValueError as exc:
                raise SystemExit("REALTIME_VAD_THRESHOLD 必须是 0 到 1 之间的数字。") from exc
            if not 0.0 <= vad_threshold <= 1.0:
                raise SystemExit("REALTIME_VAD_THRESHOLD 必须在 0 到 1 之间。")
        else:
            vad_threshold = None

        instructions = os.getenv("REALTIME_INSTRUCTIONS", "").strip() or DEFAULT_INSTRUCTIONS

        host = os.getenv("HOST", "").strip() or DEFAULT_HOST
        try:
            port = int(os.getenv("PORT", "").strip() or DEFAULT_PORT)
        except ValueError as exc:
            raise SystemExit("PORT 必须是整数。") from exc

        origins = frozenset(
            origin.strip().rstrip("/")
            for origin in os.getenv("ALLOWED_ORIGINS", "").split(",")
            if origin.strip()
        )

        return cls(
            api_key=api_key,
            base_url=base_url,
            model=model,
            api_schema=api_schema,
            voice=voice,
            vad_threshold=vad_threshold,
            instructions=instructions,
            host=host,
            port=port,
            allowed_origins=origins,
        )
