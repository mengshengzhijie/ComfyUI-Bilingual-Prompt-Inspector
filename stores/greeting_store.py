"""问候/提醒的配置：提示词 + 可选的独立 AI（不填就用助手设置里的那套）。

单独一个文件而不是塞进 assistant_store：问候是独立功能，以后还要加运行时长、
生成张数这些项目，各自演化更省心。密钥只落本地文件，接口只回「是否已配」。
"""

import json
import os
import random
import tempfile
from pathlib import Path
try:
    from ..core.paths import DATA_DIR
except ImportError:  # 测试里以单文件方式加载
    from core.paths import DATA_DIR

MAX_PROMPT_CHARS = 8000
MAX_FIELD_CHARS = 500
MAX_SLOT_CHARS = 600
DEFAULT_TEMPERATURE = 0.8

# 进入问候按时段分五档，键名和前端 welcomeSlot() 一一对应
WELCOME_SLOTS = ("morning", "noon", "afternoon", "evening", "night")

# 默认文案放在 data/greeting_defaults.json：不进代码、可读可改，也随发布包一起走。
# Python 这边只负责读，读不到就当空字符串（AI 会退化成没有系统提示词的样子）。
DEFAULTS_PATH = DATA_DIR / "greeting_defaults.json"
# 省 token 模式用的紧凑版：结构一样、句子更短，由「省 AI Token」开关切换。
COMPACT_DEFAULTS_PATH = DATA_DIR / "greeting_compact.json"


def _load_defaults():
    try:
        payload = json.loads(DEFAULTS_PATH.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        payload = {}
    if not isinstance(payload, dict):
        payload = {}
    welcome = payload.get("welcome")
    return {
        "prompt": str(payload.get("prompt") or ""),
        "persona_prompt": str(payload.get("persona_prompt") or ""),
        "time_prompt": str(payload.get("time_prompt") or ""),
        "image_prompt": str(payload.get("image_prompt") or ""),
        "welcome_prompt": str(payload.get("welcome_prompt") or ""),
        "error_prompt": str(payload.get("error_prompt") or ""),
        "idle_prompt": str(payload.get("idle_prompt") or ""),
        # 进入时的问候：固定文案，按时段分，不走 AI、也不给 UI 编辑
        "welcome": welcome if isinstance(welcome, dict) else {},
    }


_DEFAULTS = _load_defaults()
DEFAULT_PROMPT = _DEFAULTS["prompt"]
DEFAULT_PERSONA_PROMPT = _DEFAULTS["persona_prompt"]
DEFAULT_TIME_PROMPT = _DEFAULTS["time_prompt"]
DEFAULT_IMAGE_PROMPT = _DEFAULTS["image_prompt"]
DEFAULT_WELCOME_PROMPT = _DEFAULTS["welcome_prompt"]
DEFAULT_ERROR_PROMPT = _DEFAULTS["error_prompt"]
DEFAULT_IDLE_PROMPT = _DEFAULTS["idle_prompt"]


def _load_compact():
    """紧凑版只取六段提示词；读不到就整份退回默认版，省 token 开关也不至于把话弄丢。"""
    try:
        payload = json.loads(COMPACT_DEFAULTS_PATH.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        payload = {}
    if not isinstance(payload, dict):
        payload = {}
    values = {key: str(payload.get(key) or "") for key in (
        "prompt", "time_prompt", "image_prompt", "welcome_prompt", "error_prompt", "idle_prompt",
    )}
    if not any(values.values()):
        return {key: _DEFAULTS.get(key, "") for key in values}
    return values


_COMPACT = _load_compact()

# 每次请求随机抽一条「换个角度」，拼在规则末尾。
# 不加这个，同一个场景连着几次很容易都是「标题 + 安慰 + 喝水」——提示词和温度都固定，
# 模型每次从同一个出发点起跑，看多了就腻。每条只说方向，不写具体句子，留给模型发挥。
# 省 token 模式不追加（那套的目的就是把请求压到最短）。
_VARIATIONS = {
    "": [
        "这次别提「休息」和「喝水」，挑一个具体的东西说（显存、进度条、滚动条都行）",
        "用一个问题开头，别急着给答案",
        "拿刚才看到的一件小事打个比方",
        "只说一句你观察到的事，不加评价",
        "故意卖个关子，让用户猜你在想什么",
        "来一句没头没尾的联想，别解释",
    ],
    "time": [
        "这次别劝「起来走走」，改说一个很小的具体动作",
        "从「眼睛」「脖子」「后背」里只挑一个说",
        "先说一句抱怨，再拐回关心",
        "反着说：坐着也挺好，只是……",
        "拿「又跑了几张图」打趣，别念健康经",
        "别从「该休息了」起手，换个完全不相干的开头",
    ],
    "images": [
        "夸一个很具体的细节，别用「太棒了」",
        "假装你只看到其中一张，只说它",
        "先挑剔一句，再补一句真心的",
        "猜一猜这张图是怎么弄出来的",
        "吐槽一下模型这次听不听话",
        "别评价画面，说点你联想到的东西",
    ],
    "welcome": [
        "别问「吃了吗」，换一个更小的问题",
        "用一个具体的时间细节开头（窗外、桌上的东西都行）",
        "说一句和今天完全无关的闲话",
        "先卖个关子，让用户猜你发现了什么",
        "别扭捏，直接说一句此刻的感觉",
        "别打招呼，从半句话开始",
    ],
    "error": [
        "别说「失败很正常」，讲讲你自己搞砸过的事",
        "不安慰，直接吐槽那个模型",
        "用很短的一句话回应，不解释",
        "把这次失败说成一场小意外",
        "反着夸一句：至少这次崩得挺干脆",
        "别谈这次，说点别的把人带开",
    ],
    "idle": [
        "别问「在忙什么」，说一句自言自语",
        "分享一个没头没尾的想法",
        "假装你刚发现了什么，只说一半",
        "提一个不相干的问题，不用等回答",
        "讲一件微不足道的小事，讲细一点",
        "从「刚才那一下」说起，别解释是什么",
    ],
}


# scene 参数 → 六段提示词里对应的键
_SCENE_KEYS = {
    "time": "time_prompt",
    "images": "image_prompt",
    "welcome": "welcome_prompt",
    "error": "error_prompt",
    "idle": "idle_prompt",
}


def _clamp_temperature(value):
    """温度只收 0–2，写歪了就退回默认值。"""
    try:
        number = float(value)
    except (TypeError, ValueError):
        return DEFAULT_TEMPERATURE
    return max(0.0, min(2.0, round(number, 2)))


def _clean_flag(value):
    """「开关 + 可选提示词」的配置：失败安慰 / 静默招呼 / 统一人格底色都用它。"""
    raw = value if isinstance(value, dict) else {}
    prompt = raw.get("prompt")
    return {
        "enabled": raw.get("enabled") is True,
        "prompt": prompt.strip()[:MAX_PROMPT_CHARS] if isinstance(prompt, str) else "",
    }


def _clean_welcome_slot(value):
    raw = value if isinstance(value, dict) else {}
    title = raw.get("title")
    body = raw.get("body")
    return {
        "title": title.strip()[:MAX_FIELD_CHARS] if isinstance(title, str) else "",
        "body": body.strip()[:MAX_SLOT_CHARS] if isinstance(body, str) else "",
    }


def _clean_welcome_rule(value):
    """进入问候：AI 规则 + 五个时段的固定文案。空字符串表示「用默认」。"""
    raw = value if isinstance(value, dict) else {}
    prompt = raw.get("prompt")
    slots = raw.get("slots") if isinstance(raw.get("slots"), dict) else {}
    return {
        "prompt": prompt.strip()[:MAX_PROMPT_CHARS] if isinstance(prompt, str) else "",
        "slots": {name: _clean_welcome_slot(slots.get(name)) for name in WELCOME_SLOTS},
    }


def _clean_rule(value, number_key, default_number, low, high):
    """一条场景规则：开关 + 一个数值 + 自己的提示词。"""
    raw = value if isinstance(value, dict) else {}
    try:
        number = int(float(raw.get(number_key, default_number)))
    except (TypeError, ValueError):
        number = default_number
    prompt = raw.get("prompt")
    return {
        "enabled": raw.get("enabled") is True,
        number_key: max(low, min(high, number)),
        "prompt": prompt.strip()[:MAX_PROMPT_CHARS] if isinstance(prompt, str) else "",
    }


def _default_config_path():
    return DATA_DIR / "greeting" / "config.json"


class GreetingStore:
    def __init__(self, config_path=None):
        self.path = Path(config_path or _default_config_path())
        self._cache = None
        # 每个场景一副洗好的牌：一整轮用完才重洗，所以池子里每条都轮到之前不会重样
        self._variation_decks = {}
        self._last_variation = {}

    def _load(self):
        if self._cache is not None:
            return self._cache
        try:
            payload = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            payload = {}
        if not isinstance(payload, dict):
            payload = {}
        prompt = payload.get("prompt")
        self._cache = {
            "prompt": prompt if isinstance(prompt, str) and prompt.strip() else DEFAULT_PROMPT,
            # 省 token 与统一人格底色互斥，两个都为真时以省 token 为准
            "save_tokens": payload.get("save_tokens") is True,
            "use_assistant_ai": payload.get("use_assistant_ai", True) is not False,
            "api_base_url": str(payload.get("api_base_url") or "")[:MAX_FIELD_CHARS],
            "model": str(payload.get("model") or "")[:MAX_FIELD_CHARS],
            "api_key": str(payload.get("api_key") or "")[:MAX_FIELD_CHARS],
            "temperature": _clamp_temperature(payload.get("temperature", DEFAULT_TEMPERATURE)),
            "welcome_rule": _clean_welcome_rule(payload.get("welcome_rule")),
            "persona": _clean_flag(payload.get("persona")),
            "error_rule": _clean_flag(payload.get("error_rule")),
            "random_rule": _clean_rule(payload.get("random_rule"), "chance", 10, 2, 1440),
            "idle_rule": _clean_flag(payload.get("idle_rule")),
            "time_rule": _clean_rule(payload.get("time_rule"), "minutes", 30, 1, 480),
            "image_rule": _clean_rule(payload.get("image_rule"), "count", 10, 1, 500),
        }
        return self._cache

    def config(self):
        """给前端看的版本：不回密钥，只回有没有配过。"""
        data = self._load()
        return {
            "prompt": data["prompt"],
            "default_prompt": DEFAULT_PROMPT,
            "default_time_prompt": DEFAULT_TIME_PROMPT,
            "default_image_prompt": DEFAULT_IMAGE_PROMPT,
            "welcome": _DEFAULTS["welcome"],
            # 用户填的固定文案 + 回退默认之后的实际值，前端文本框直接用这份
            "welcome_rule": data["welcome_rule"],
            "welcome_slots": self.welcome_slots(),
            "persona": data["persona"],
            "default_persona_prompt": DEFAULT_PERSONA_PROMPT,
            "save_tokens": data["save_tokens"],
            "default_welcome_prompt": DEFAULT_WELCOME_PROMPT,
            "default_welcome_slots": _DEFAULTS["welcome"],
            "default_error_prompt": DEFAULT_ERROR_PROMPT,
            "default_idle_prompt": DEFAULT_IDLE_PROMPT,
            "use_assistant_ai": data["use_assistant_ai"],
            "api_base_url": data["api_base_url"],
            "model": data["model"],
            "api_key_configured": bool(data["api_key"]),
            "temperature": data["temperature"],
            "error_rule": data["error_rule"],
            "random_rule": data["random_rule"],
            "idle_rule": data["idle_rule"],
            "time_rule": data["time_rule"],
            "image_rule": data["image_rule"],
        }

    def prompt(self):
        return self._load()["prompt"]

    def prompt_for(self, scene=""):
        data = self._load()
        if data["save_tokens"]:
            # 省 token 模式：一律用紧凑版，不拼人格、也不读界面上改过的长文案 ——
            # 目的就是把每次请求的系统提示词压到最短，任何自定义都算超预算。
            return _COMPACT.get(_SCENE_KEYS.get(scene, "prompt"), "") or DEFAULT_PROMPT
        if scene == "time":
            base = data["time_rule"]["prompt"] or DEFAULT_TIME_PROMPT
        elif scene == "images":
            base = data["image_rule"]["prompt"] or DEFAULT_IMAGE_PROMPT
        elif scene == "welcome":
            base = data["welcome_rule"]["prompt"] or DEFAULT_WELCOME_PROMPT or DEFAULT_PROMPT
        elif scene == "error":
            base = data["error_rule"]["prompt"] or DEFAULT_ERROR_PROMPT or DEFAULT_PROMPT
        elif scene == "idle":
            base = data["idle_rule"]["prompt"] or DEFAULT_IDLE_PROMPT or DEFAULT_PROMPT
        else:
            base = data["prompt"]
        prompt = self._with_persona(data, base)
        hint = self._variation(scene)
        return f"{prompt}\n\n本次换个角度：{hint}" if hint else prompt

    def _variation(self, scene):
        pool = _VARIATIONS.get(scene) or _VARIATIONS[""]
        deck = self._variation_decks.get(scene)
        if not deck:
            deck = list(pool)
            random.shuffle(deck)
            # 新一局的第一张别和上一局最后一张撞，否则跨轮出现「连着两次一样」
            if len(deck) > 1 and deck[0] == self._last_variation.get(scene):
                deck[0], deck[1] = deck[1], deck[0]
        pick = deck.pop(0)
        self._variation_decks[scene] = deck
        self._last_variation[scene] = pick
        return pick

    def _with_persona(self, data, prompt):
        """人格底色接在最前面：先定语气，再领具体任务。关掉或留空就当没有。"""
        persona = data["persona"]
        if not persona["enabled"]:
            return prompt
        text = persona["prompt"].strip() or DEFAULT_PERSONA_PROMPT.strip()
        return f"{text}\n\n{prompt}".strip() if text else prompt

    def welcome_slots(self):
        """实际生效的按时段文案：用户填过的优先，留空则回退 data 里的默认。"""
        data = self._load()
        result = {}
        for name in WELCOME_SLOTS:
            default = _DEFAULTS["welcome"].get(name) or {}
            mine = data["welcome_rule"]["slots"].get(name) or {}
            result[name] = {
                "title": mine.get("title") or default.get("title") or "",
                "body": mine.get("body") or default.get("body") or "",
            }
        return result

    def temperature(self):
        return self._load()["temperature"]

    def save(self, payload):
        if not isinstance(payload, dict):
            raise ValueError("请求内容格式不正确")
        data = dict(self._load())

        if "prompt" in payload:
            # 空字符串表示「回到默认文案」，不再报错 —— 界面上文本框平时显示的就是
            # 默认全文，原样保存时提交空串，才不会把默认文案固化进配置里。
            data["prompt"] = str(payload.get("prompt") or "").strip()[:MAX_PROMPT_CHARS]
        if "save_tokens" in payload:
            data["save_tokens"] = payload.get("save_tokens") is True
        if "use_assistant_ai" in payload:
            data["use_assistant_ai"] = payload.get("use_assistant_ai") is not False
        for key in ("api_base_url", "model"):
            if key in payload:
                data[key] = str(payload.get(key) or "").strip()[:MAX_FIELD_CHARS]
        # 密钥留空 = 保持原来那份，避免每次改别的字段都要重敲
        if payload.get("clear_api_key"):
            data["api_key"] = ""
        elif payload.get("api_key"):
            data["api_key"] = str(payload["api_key"]).strip()[:MAX_FIELD_CHARS]
        if "temperature" in payload:
            data["temperature"] = _clamp_temperature(payload.get("temperature"))
        if isinstance(payload.get("error_rule"), dict):
            data["error_rule"] = _clean_flag({**data["error_rule"], **payload["error_rule"]})
        if isinstance(payload.get("random_rule"), dict):
            data["random_rule"] = _clean_rule(
                {**data["random_rule"], **payload["random_rule"]}, "chance", 10, 2, 1440
            )
        if isinstance(payload.get("idle_rule"), dict):
            data["idle_rule"] = _clean_flag({**data["idle_rule"], **payload["idle_rule"]})
        if isinstance(payload.get("time_rule"), dict):
            merged = {**data["time_rule"], **payload["time_rule"]}
            data["time_rule"] = _clean_rule(merged, "minutes", 30, 1, 480)
        if isinstance(payload.get("image_rule"), dict):
            merged = {**data["image_rule"], **payload["image_rule"]}
            data["image_rule"] = _clean_rule(merged, "count", 10, 1, 500)
        if isinstance(payload.get("persona"), dict):
            data["persona"] = _clean_flag({**data["persona"], **payload["persona"]})
        if isinstance(payload.get("welcome_rule"), dict):
            incoming = payload["welcome_rule"]
            merged = {**data["welcome_rule"], **incoming}
            # slots 是嵌套的，浅合并会把这次没提交的时段一起冲掉，这里单独并一层
            if isinstance(incoming.get("slots"), dict):
                merged["slots"] = {**data["welcome_rule"]["slots"], **incoming["slots"]}
            data["welcome_rule"] = _clean_welcome_rule(merged)

        # 省 token 与统一人格底色互斥：谁这次被打开，就以谁为准，另一个同步关掉
        if "save_tokens" in payload and data["save_tokens"]:
            data["persona"]["enabled"] = False
        elif isinstance(payload.get("persona"), dict) and data["persona"]["enabled"]:
            data["save_tokens"] = False

        self._write(data)
        return self.config()

    def _write(self, data):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        fd, temp_name = tempfile.mkstemp(prefix="greeting_", suffix=".json", dir=self.path.parent)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                json.dump(data, handle, ensure_ascii=False, indent=2)
                handle.write("\n")
            os.replace(temp_name, self.path)
        finally:
            if os.path.exists(temp_name):
                os.unlink(temp_name)
        # 不缓存刚写进去的原始值：空 prompt 这类「表示跟随默认」的字段要在下次
        # _load() 里重新规范化，直接缓存会让 config() 原样返回空字符串。
        self._cache = None

    # 走问候自己的 AI 时返回覆盖值；用助手那套则返回 None。
    # 配不全直接报错，由调用方转成用户可读的提示。
    def ai_override(self):
        data = self._load()
        if data["use_assistant_ai"]:
            return None
        base = data["api_base_url"].strip()
        model = data["model"].strip()
        key = data["api_key"].strip()
        missing = [name for name, value in (("API 地址", base), ("模型名称", model), ("密钥", key)) if not value]
        if missing:
            raise ValueError(
                f"问候的 AI 还没配全（缺 {('、'.join(missing))}）：请在「问候与提醒 → 问候的 AI」里补齐，"
                "或打开「使用助手设置里的 AI」"
            )
        return {"openai_base_url": base, "openai_model": model, "openai_api_key": key}
