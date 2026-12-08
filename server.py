import asyncio
import json
import os
import sqlite3
import re
import secrets
import time
from collections import deque
from functools import wraps
from urllib.parse import urlparse

from aiohttp import ClientSession, ClientTimeout, web
from comfy import model_management
from server import PromptServer

from .stores.assistant_store import (
    AI_PROVIDER_PREFIXES,
    AI_SERVICES,
    BAIDU_ERROR_MESSAGES,
    BAIDU_QPS_DEFAULT,
    BAIDU_TIMEOUT_SECONDS,
    BAIDU_TRANSLATE_ENDPOINT,
    AssistantStore,
    baidu_split_query,
    baidu_translate_params,
    dictionary_translate,
    normalize_ai_base_url,
    ollama_tags_endpoint,
    openai_chat_endpoint,
    openai_models_endpoint,
    parse_json_body,
    sanitize_anima_prompt,
    sanitize_natural_prompt,
    translation_direction,
    upstream_error_message,
)
from .stores.dictionary_store import DictionaryStore, normalize_key
from .core.text import find_duplicates, match_category, parse_category_result
from .stores.saved_prompt_store import (
    MAX_IMAGE_BYTES,
    SavedPromptStore,
)
from .stores.library_store import LibraryStore
from .stores.rule_preset_store import RulePresetStore
from .stores.greeting_store import GreetingStore
from .core.upstream_store import UpstreamSettings
from .stores.token_color_store import TokenColorStore


store = DictionaryStore()
token_color_store = TokenColorStore()
assistant_store = AssistantStore()
assistant_store.config()  # 进程启动时立即清除与当前安装身份不匹配的旧配置和凭据

_SESSION_TOKEN = secrets.token_urlsafe(32)
_MAX_JSON_BYTES = 8 * 1024 * 1024
_MAX_ASSISTANT_JSON_BYTES = 256 * 1024
_MODEL_LIST_TIMEOUT_SECONDS = 20
_ASSISTANT_RATE_WINDOW = 60.0
_ASSISTANT_RATE_LIMIT = 30
_assistant_requests = deque()
_assistant_slots = asyncio.Semaphore(2)
# 百度翻译的全局 QPS 节流：所有百度请求共用一条时间轴，跨请求生效。
# 之前是每个请求内部 sleep(1.1)，只有单次文本被拆成多块时才生效，逐条翻译等于没节流。
_baidu_gate = asyncio.Lock()
_baidu_next_slot = 0.0


class AssistantLimitError(ValueError):
    pass


def error_response(error, status=400):
    return web.json_response({"success": False, "error": str(error)}, status=status)


def _same_origin(request):
    if request.headers.get("Sec-Fetch-Site", "").lower() == "cross-site":
        return False
    origin = request.headers.get("Origin", "").strip()
    if not origin:
        return True
    parsed = urlparse(origin)
    return parsed.scheme in {"http", "https"} and parsed.netloc.lower() == request.host.lower()


def _request_allowed(request):
    supplied = request.headers.get("X-BPI-Token", "")
    return _same_origin(request) and secrets.compare_digest(supplied, _SESSION_TOKEN)


def protected_route(method, path):
    def decorator(handler):
        @wraps(handler)
        async def guarded(request):
            if not _request_allowed(request):
                return error_response("请求未通过双语检查器的本机会话验证", 403)
            try:
                return await handler(request)
            except web.HTTPRequestEntityTooLarge as error:
                return error_response(error.reason or "请求内容过大", 413)

        getattr(PromptServer.instance.routes, method.lower())(path)(guarded)
        return guarded
    return decorator


async def _read_json(request, max_bytes=_MAX_JSON_BYTES):
    length = request.content_length
    if length is not None and length > max_bytes:
        raise ValueError(f"请求内容过大，最大允许 {max_bytes // 1024} KB")
    raw = await request.read()
    if len(raw) > max_bytes:
        raise ValueError(f"请求内容过大，最大允许 {max_bytes // 1024} KB")
    try:
        return json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise web.HTTPBadRequest(reason="请求不是有效的 UTF-8 JSON") from error


def _consume_assistant_rate_limit():
    now = time.monotonic()
    while _assistant_requests and now - _assistant_requests[0] >= _ASSISTANT_RATE_WINDOW:
        _assistant_requests.popleft()
    if len(_assistant_requests) >= _ASSISTANT_RATE_LIMIT:
        raise AssistantLimitError("助手请求过于频繁，请稍后再试")
    _assistant_requests.append(now)


def _clean_assistant_result(value):
    text = str(value or "").strip()
    fenced = re.fullmatch(r"```(?:text|plaintext)?\s*([\s\S]*?)\s*```", text, re.IGNORECASE)
    return fenced.group(1).strip() if fenced else text


def _category_prompt(english, chinese, categories):
    """把一条词条和现有分类清单拼成模型输入。分类清单是判断依据，别省。"""
    lines = [f"英文标签：{english}", f"当前中文名：{chinese or '（尚无）'}", "现有分类清单：" + ("、".join(categories) or "（空）")]
    return "\n".join(lines)


def _dictionary_explain(text):
    parts = [part.strip() for part in re.split(r"[,，、\r\n]+", str(text or "")) if part.strip()]
    if not parts:
        raise ValueError("待翻译文本为空")
    snapshot = store.snapshot()
    local = {normalize_key(tag["english"]): tag for tag in snapshot["tags"]}
    output = []
    missing = []
    for part in parts:
        weighted = re.fullmatch(r"\((.+):\s*(-?(?:\d+(?:\.\d*)?|\.\d+))\)", part)
        lookup_part = weighted.group(1).strip() if weighted else part
        entry = local.get(normalize_key(lookup_part))
        if not entry:
            matches = store.lookup_large_tags([lookup_part])
            entry = matches[0] if matches else None
        if not entry:
            missing.append(lookup_part)
            continue
        chinese = entry["chinese"]
        output.append(f"({chinese}:{weighted.group(2)})" if weighted else chinese)
    if missing:
        raise ValueError(
            f"纯词库模式暂未收录：{'、'.join(missing[:8])}。可在“词库搜索”查找候选、"
            "手动加入个人词库，或按需配置免费的本地 Ollama / LM Studio。"
        )
    return "，".join(output)


async def _baidu_throttle(qps):
    """按账号 QPS 给百度请求排号；多留 10% 余量，避免边界抖动踩到 54003。"""
    global _baidu_next_slot
    interval = (1.0 / max(float(qps), 0.1)) * 1.1
    async with _baidu_gate:
        now = time.monotonic()
        slot = max(now, _baidu_next_slot)
        _baidu_next_slot = slot + interval
    delay = slot - time.monotonic()
    if delay > 0:
        await asyncio.sleep(delay)


async def _baidu_translate(text, to_lang):
    config = assistant_store.config()
    appid = str(config.get("baidu_appid") or "").strip()
    secret_key = str(config.get("baidu_secret_key") or "").strip()
    if not appid or not secret_key:
        raise ValueError("尚未填写百度翻译的 APP ID 或密钥")
    chunks = baidu_split_query(text)
    if not chunks:
        raise ValueError("待翻译文本为空")
    qps = config.get("baidu_qps") or BAIDU_QPS_DEFAULT
    timeout = ClientTimeout(total=BAIDU_TIMEOUT_SECONDS)
    results = []
    async with ClientSession(timeout=timeout) as session:
        for chunk in chunks:
            await _baidu_throttle(qps)
            params = baidu_translate_params(appid, secret_key, chunk, to_lang)
            async with session.post(BAIDU_TRANSLATE_ENDPOINT, data=params) as response:
                if response.status >= 400:
                    raise ValueError(f"百度翻译请求失败：HTTP {response.status}")
                data = await response.json(content_type=None)
            if not isinstance(data, dict):
                raise ValueError("百度翻译返回了无法解析的内容")
            if data.get("error_code"):
                code = str(data["error_code"])
                message = BAIDU_ERROR_MESSAGES.get(code) or data.get("error_msg") or f"错误码 {code}"
                raise ValueError(f"百度翻译失败：{message}")
            results.append("\n".join(str(item.get("dst", "")) for item in data.get("trans_result") or []))
    result = "\n".join(results).strip()
    if not result:
        raise ValueError("百度翻译没有返回译文")
    return result


async def _call_ai_assistant(action, text, instruction, config, connection_test=False, scene=""):
    """翻译/优化都走这里。优化类恒走 AI；翻译类在翻译服务就是某个 AI 后端时也走 AI。"""
    # 两个后端各一套配置和规则。选 OpenAI / Ollama 当翻译服务时它就是后端；
    # 选词库 / 百度时翻译不走 AI，优化仍走，这时用 ai_provider 决定读哪一套
    prefix = AI_PROVIDER_PREFIXES.get(config.get("translate_service")) or AI_PROVIDER_PREFIXES.get(
        config.get("ai_provider", "openai_compatible"), "openai"
    )
    # 问候有自己的温度，和翻译那套分开：不论用哪个后端，这里都换成问候的设置
    if action == "greeting":
        config = {**config, f"{prefix}_temperature": greeting_store.temperature()}
    # 词库分类可以单独给温度；设置里没开（null）就沿用同后端的助手默认温度
    if action == "categorize" and config.get(f"{prefix}_category_temperature") is not None:
        config = {**config, f"{prefix}_temperature": config[f"{prefix}_category_temperature"]}
    if not config.get(f"{prefix}_model"):
        raise ValueError("尚未填写 AI 模型名称（“翻译并优化”“优化”以及 AI 翻译都需要）")
    rule = {
        "translate": config[f"{prefix}_translation_rule"],
        "explain": config[f"{prefix}_translation_rule"],
        "translate_optimize": config[f"{prefix}_translate_optimize_rule"],
        "optimize": config[f"{prefix}_optimization_rule"],
        # 自然语言模式下的「优化」：输入可以是中文，输出是英文自然语句，不走 Anima 标点规则
        "optimize_natural": config[f"{prefix}_natural_rule"],
        # 词库页给未分类词条补分类：规则在「设置 → 助手设置 → AI 规则 → 词库优化规则」里改，
        # 候选分类随请求带过来
        "categorize": config[f"{prefix}_category_rule"],
        # 问候按场景取：手动请求 / 久坐提醒 / 生成张数，各有各的那句要求
        "greeting": greeting_store.prompt_for(scene),
    }[action]
    if connection_test:
        rule = "你是连接测试助手。"
        text = "只回复 OK"
    if not connection_test and action in {"translate", "explain"}:
        direction = "中文或中英混合内容翻译为英文；保留原本正确的英文标签" if translation_direction(text) == "to_english" else "英文翻译为中文"
        if action == "explain":
            direction = "将单个英文标签或英文自然语言片段翻译为简洁、忠实的中文"
        rule = f"{rule}\n\n本次任务方向：{direction}。"
    elif not connection_test and action == "translate_optimize":
        rule = f"{rule}\n\n本次任务：无论输入语言为何，最终必须输出经过优化的英文 Anima 提示词。"
    elif not connection_test and action == "optimize":
        if re.search(r"[\u3400-\u9fff]", text):
            raise ValueError("“优化”在标签模式下只接受英文；中文或混合文本请使用“翻译并优化”，或把模式切到“自然语言”")
        rule = f"{rule}\n\n本次任务：整理现有英文内容，不承担翻译。"
    elif not connection_test and action == "categorize":
        # 白名单开着就是硬约束：清单外的分类不许造。放在规则后面，压倒用户规则里的
        # 「没有合适的可以新建」—— 用户开这个开关要的就是这个效果
        if config.get("category_whitelist_enabled"):
            rule = f"{rule}\n\n本次任务附加约束：分类只能从给出的分类清单里选一个，不要新建分类。"
    elif not connection_test and action == "greeting":
        if scene in {"time", "images"}:
            # 这两种自动提示的标题由前端固定（比如「当前在线 32 分钟」），AI 只负责正文
            rule = f"{rule}\n\n本次任务：只写正文，2 到 3 句，不要标题、不要列表、不要前缀标签。"
        elif scene == "welcome":
            rule = f"{rule}\n\n本次任务：按上面的要求打一声招呼，第一行写标题。"
        elif scene in {"error", "idle"}:
            rule = f"{rule}\n\n本次任务：按上面的要求说一句，第一行写标题，不要提报错细节。"
        else:
            rule = f"{rule}\n\n本次任务：按上面的要求写一条新的提醒。"
    elif not connection_test and action == "optimize_natural":
        # 自然语言模式允许中文输入：先译后整理，输出一段英文自然语句
        direction = "先把中文忠实译为英文，再整理表达" if translation_direction(text) == "to_english" else "整理现有英文内容，不承担翻译"
        rule = f"{rule}\n\n本次任务方向：{direction}。"
    if instruction:
        rule = f"{rule}\n\n用户本次附加要求优先遵循：{instruction.strip()}"
    timeout = ClientTimeout(total=config[f"{prefix}_timeout_seconds"])
    if prefix == "ollama":
        # Ollama 只允许本机回环地址：这里再校验一次，挡住手改配置文件的情况
        base = normalize_ai_base_url(config["ollama_base_url"])
        if base.endswith("/v1"):
            base = base[:-3].rstrip("/")
        endpoint = base if base.endswith("/api/chat") else f"{base}/api/chat"
        payload = {
            "model": config["ollama_model"],
            "stream": False,
            "messages": [{"role": "system", "content": rule}, {"role": "user", "content": text}],
            "options": {"temperature": config["ollama_temperature"]},
        }
        async with ClientSession(timeout=timeout) as session:
            async with session.post(endpoint, json=payload) as response:
                body = await response.text()
                if response.status >= 400:
                    raise ValueError(upstream_error_message(body, response.status, "Ollama"))
        result = parse_json_body(body, "Ollama").get("message", {}).get("content")
    else:
        # OpenAI 兼容：远端必须 https，本机回环才允许 http
        base = normalize_ai_base_url(config["openai_base_url"], allow_remote=True)
        if not base:
            raise ValueError("尚未填写 OpenAI 兼容 API 地址")
        headers = {"Content-Type": "application/json"}
        if config.get("openai_api_key"):
            headers["Authorization"] = f"Bearer {config['openai_api_key']}"
        payload = {
            "model": config["openai_model"],
            "temperature": config["openai_temperature"],
            "messages": [{"role": "system", "content": rule}, {"role": "user", "content": text}],
        }
        async with ClientSession(timeout=timeout) as session:
            async with session.post(openai_chat_endpoint(base), headers=headers, json=payload) as response:
                body = await response.text()
                if response.status >= 400:
                    raise ValueError(upstream_error_message(body, response.status, "API"))
        choices = parse_json_body(body, "API").get("choices")
        result = choices[0].get("message", {}).get("content") if choices else None
    result = _clean_assistant_result(result)
    if not result:
        raise ValueError("模型没有返回文本结果")
    if len(result) > 50000:
        raise ValueError("模型返回内容异常过长")
    if action == "optimize_natural":
        result = sanitize_natural_prompt(result)
    elif action in {"translate_optimize", "optimize"}:
        result = sanitize_anima_prompt(result)
    return result


async def _call_configured_assistant(action, text, instruction="", connection_test=False, scene=""):
    config = assistant_store.config()
    if action == "greeting" and not connection_test:
        override = greeting_store.ai_override()
        if override:
            # 问候单独配的 AI：强制走 OpenAI 兼容那套分支
            config = {**config, **override, "translate_service": "openai_compatible"}
        elif config["translate_service"] not in AI_SERVICES:
            raise ValueError(
                "问候没有可用的 AI：请打开「问候与提醒 → 问候的 AI → 使用助手设置里的 AI」，"
                "并把助手设置切到 AI 翻译，或在问候里单独填一套 API"
            )
    translate_service = config["translate_service"]
    # “翻译并优化”“优化”“补分类”恒走 AI；翻译/解释在翻译服务就是某个 AI 后端时也走 AI
    needs_ai = action in {"translate_optimize", "optimize", "optimize_natural", "categorize", "greeting"} or (
        action in {"translate", "explain"} and translate_service in AI_SERVICES
    )
    if needs_ai:
        return await _call_ai_assistant(action, text, instruction, config, connection_test, scene)
    # 以下只处理 translate/explain 且翻译服务不是 AI
    if translate_service == "dictionary":
        if connection_test:
            return "纯词库模式可用"
        return dictionary_translate(text, store) if translation_direction(text) == "to_english" else _dictionary_explain(text)
    if translate_service == "baidu":
        if instruction:
            raise ValueError("百度翻译不支持附加要求，请把要求并入待翻译文本")
        if connection_test:
            await _baidu_translate("连接测试", "en")
            return "百度翻译连接成功"
        to_lang = "zh" if action == "explain" or translation_direction(text) == "to_chinese" else "en"
        return await _baidu_translate(text, to_lang)
    raise ValueError("翻译服务配置异常：请在助手设置里选择词库、百度翻译、OpenAI 兼容接口或 Ollama")


@PromptServer.instance.routes.get("/bpi/session")
async def get_bpi_session(request):
    if not _same_origin(request):
        return error_response("跨站请求不能创建双语检查器会话", 403)
    return web.json_response(
        {"success": True, "data": {"token": _SESSION_TOKEN}},
        headers={"Cache-Control": "no-store"},
    )


@protected_route("get", "/bpi/assistant/config")
async def get_assistant_config(_request):
    return web.json_response({"success": True, "data": assistant_store.public_config()})


@protected_route("post", "/bpi/assistant/config")
async def save_assistant_config(request):
    try:
        result = assistant_store.update(await _read_json(request, _MAX_ASSISTANT_JSON_BYTES))
        return web.json_response({"success": True, "data": result})
    except (OSError, ValueError, web.HTTPBadRequest) as error:
        return error_response(error)


async def _list_backend_models(prefix, base_url, api_key):
    """向 AI 后端问一次「你有哪些模型」；地址沿用现有白名单，问完不留任何东西。"""
    timeout = ClientTimeout(total=_MODEL_LIST_TIMEOUT_SECONDS)
    async with ClientSession(timeout=timeout) as session:
        if prefix == "ollama":
            # Ollama 只认本机回环地址，这里再校验一次，挡住手改配置文件的情况
            base = normalize_ai_base_url(base_url)
            if not base:
                raise ValueError("尚未填写 Ollama 地址")
            async with session.get(ollama_tags_endpoint(base)) as response:
                # 先读原文再看状态码：错误应答常常不是 JSON，按 JSON 硬解析会把整个请求打崩
                body = await response.text()
                if response.status >= 400:
                    raise ValueError(upstream_error_message(body, response.status, "Ollama"))
            names = [item.get("name") for item in parse_json_body(body, "Ollama").get("models") or []]
        else:
            base = normalize_ai_base_url(base_url, allow_remote=True)
            if not base:
                raise ValueError("尚未填写 OpenAI 兼容 API 地址")
            headers = {"Authorization": f"Bearer {api_key}"} if api_key else {}
            async with session.get(openai_models_endpoint(base), headers=headers) as response:
                body = await response.text()
                if response.status >= 400:
                    raise ValueError(upstream_error_message(body, response.status, "API"))
            names = [item.get("id") for item in parse_json_body(body, "API").get("data") or []]
    models = sorted({str(name).strip() for name in names if str(name).strip()})
    if not models:
        raise ValueError("服务端没有返回任何模型；也可以直接在输入框里手写模型名称")
    return models


@protected_route("post", "/bpi/assistant/models")
async def list_assistant_models(request):
    """用表单里当前填的地址问一次模型列表，只为给下拉候选用：不写配置，也不把密钥返回浏览器。"""
    try:
        payload = await _read_json(request, _MAX_ASSISTANT_JSON_BYTES)
        if not isinstance(payload, dict):
            raise ValueError("请求内容格式不正确")
        _consume_assistant_rate_limit()
        prefix = "ollama" if payload.get("backend") == "ollama" else "openai"
        # 密钥输入框留空 = 用户已经存过、这次不想再敲一遍，就拿已存的那份去问；仍只用于这一次请求
        api_key = str(payload.get("api_key") or "").strip() or str(assistant_store.config().get(f"{prefix}_api_key") or "").strip()
        models = await _list_backend_models(prefix, str(payload.get("base_url") or "").strip(), api_key)
        return web.json_response({"success": True, "data": {"models": models}})
    except AssistantLimitError as error:
        return error_response(error, 429)
    except Exception as error:
        return error_response(error)


@protected_route("post", "/bpi/assistant/test")
async def test_assistant_connection(_request):
    try:
        _consume_assistant_rate_limit()
        try:
            await asyncio.wait_for(_assistant_slots.acquire(), timeout=0.25)
        except asyncio.TimeoutError as error:
            raise AssistantLimitError("已有多个助手任务正在运行，请稍后再试") from error
        try:
            result = await _call_configured_assistant("translate", "测试", connection_test=True)
        finally:
            _assistant_slots.release()
        return web.json_response({"success": True, "data": {"message": result}})
    except AssistantLimitError as error:
        return error_response(error, 429)
    except Exception as error:
        return error_response(error)


@protected_route("post", "/bpi/assistant/run")
async def run_assistant(request):
    try:
        payload = await _read_json(request, _MAX_ASSISTANT_JSON_BYTES)
        action = str(payload.get("action", "translate")) if isinstance(payload, dict) else "translate"
        text = str(payload.get("text", "")) if isinstance(payload, dict) else ""
        instruction = str(payload.get("instruction", "")) if isinstance(payload, dict) else ""
        scene = str(payload.get("scene", "")) if isinstance(payload, dict) else ""
        if action not in {"translate", "explain", "translate_optimize", "optimize", "optimize_natural", "greeting"}:
            raise ValueError("未知的助手操作")
        if not text.strip():
            raise ValueError("输入内容为空")
        if len(text) > 50000:
            raise ValueError("输入内容过长")
        if len(instruction) > 20000:
            raise ValueError("附加要求过长")
        # 百度翻译有自己的 QPS 节流器（_baidu_throttle），通用的「30 次 / 60 秒」
        # 计数器不再重复计数——否则逐条翻译 30 个标签之后，一分钟内再点一次会被误拦。
        # 只有真正走百度的 translate/explain 才豁免；optimize 恒走 AI，照旧计数。
        goes_to_baidu = assistant_store.config()["translate_service"] == "baidu" and action in {"translate", "explain"}
        if not goes_to_baidu:
            _consume_assistant_rate_limit()
        try:
            await asyncio.wait_for(_assistant_slots.acquire(), timeout=0.25)
        except asyncio.TimeoutError as error:
            raise AssistantLimitError("已有多个助手任务正在运行，请稍后再试") from error
        try:
            result = await _call_configured_assistant(action, text, instruction, scene=scene)
        finally:
            _assistant_slots.release()
        return web.json_response({"success": True, "data": {"text": result, "translate_service": assistant_store.config()["translate_service"]}})
    except AssistantLimitError as error:
        return error_response(error, 429)
    except (ValueError, web.HTTPBadRequest) as error:
        return error_response(error)
    except Exception as error:
        return error_response(error, 502)


@protected_route("post", "/bpi/assistant/categorize")
async def categorize_tag(request):
    """词库页「提示词优化」：问一条词条该归到哪个分类、中文名要不要改。

    单独开一个接口而不是复用 assistant/run：那个接口的契约是恒返回纯文本，
    往里面塞结构化结果会牵着所有调用方一起改。
    """
    try:
        payload = await _read_json(request, _MAX_ASSISTANT_JSON_BYTES)
        if not isinstance(payload, dict):
            raise ValueError("请求格式不正确")
        english = str(payload.get("english", "")).strip()
        chinese = str(payload.get("chinese", "")).strip()
        if not english:
            raise ValueError("英文标签为空")
        if len(english) > 500 or len(chinese) > 500:
            raise ValueError("词条内容过长")
        raw_categories = payload.get("categories") or []
        if not isinstance(raw_categories, list):
            raise ValueError("分类清单必须是数组")
        categories = []
        for item in raw_categories[:200]:
            name = str(item or "").strip()
            if name and name not in categories:
                categories.append(name)
        # 白名单以配置为准：前端可能刚改完还没保存，以前端传来的为准会被绕过
        settings = assistant_store.config()
        whitelist = []
        if settings.get("category_whitelist_enabled"):
            for name in settings.get("category_whitelist") or []:
                cleaned = str(name or "").strip()
                if cleaned and cleaned not in whitelist:
                    whitelist.append(cleaned)
        # 白名单活着就只把这几类给模型；空清单等于没开，退回词库现有分类
        if whitelist:
            categories = whitelist
        # 和其它 AI 动作共用「30 次 / 60 秒」计数器；撞上了前端会等窗口滑过去再试
        _consume_assistant_rate_limit()
        try:
            await asyncio.wait_for(_assistant_slots.acquire(), timeout=0.25)
        except asyncio.TimeoutError as error:
            raise AssistantLimitError("已有多个助手任务正在运行，请稍后再试") from error
        try:
            text = await _call_configured_assistant("categorize", _category_prompt(english, chinese, categories))
        finally:
            _assistant_slots.release()
        result = parse_category_result(text, categories)
        if whitelist:
            # 模型没听话、给了清单外的分类时不拦（留给人决定），但要把原值和判定带回去
            matched = match_category(result["category"], whitelist)
            result["raw_category"] = result["category"]
            result["whitelisted"] = bool(matched)
            if matched:
                result["category"] = matched
        return web.json_response({"success": True, "data": result})
    except AssistantLimitError as error:
        return error_response(error, 429)
    except (ValueError, web.HTTPBadRequest) as error:
        return error_response(error)
    except Exception as error:
        return error_response(error, 502)


@protected_route("get", "/bpi/greeting/config")
async def get_greeting_config(_request):
    return web.json_response({"success": True, "data": greeting_store.config()})


@protected_route("post", "/bpi/greeting/config")
async def save_greeting_config(request):
    try:
        payload = await _read_json(request, _MAX_ASSISTANT_JSON_BYTES)
        return web.json_response({"success": True, "data": greeting_store.save(payload)})
    except (ValueError, web.HTTPBadRequest) as error:
        return error_response(error)


@protected_route("get", "/bpi/dictionary")
async def get_dictionary(_request):
    try:
        return web.json_response({"success": True, "data": store.snapshot()})
    except (OSError, ValueError) as error:
        return error_response(error, 500)


# 节点标签卡的颜色配置：色块池只读（用户可以直接编辑 data/token_colors.json），
# 按词库配色由侧边栏「颜色」区写回同一个文件。
@protected_route("get", "/bpi/token-colors")
async def get_token_colors(_request):
    try:
        return web.json_response({"success": True, "data": token_color_store.config()})
    except OSError as error:
        return error_response(error, 500)


@protected_route("post", "/bpi/token-colors/colors")
async def save_token_colors(request):
    try:
        payload = await _read_json(request, _MAX_JSON_BYTES)
        if not isinstance(payload, dict):
            raise ValueError("配色内容必须是对象")
        data = token_color_store.save_colors(payload.get("pack_colors"), payload.get("anima_colors"))
        return web.json_response({"success": True, "data": data})
    except (OSError, ValueError) as error:
        return error_response(error)


@protected_route("post", "/bpi/large/lookup")
async def lookup_large_dictionary(request):
    try:
        payload = await _read_json(request)
        terms = payload.get("terms", []) if isinstance(payload, dict) else []
        return web.json_response({"success": True, "data": store.lookup_large_tags(terms)})
    except (ValueError, web.HTTPBadRequest) as error:
        return error_response(error)
    except (OSError, sqlite3.Error) as error:
        return error_response(error, 500)


@protected_route("get", "/bpi/large/search")
async def search_large_dictionary(request):
    try:
        query = request.query.get("q", "")
        limit = request.query.get("limit", "40")
        offset = request.query.get("offset", "0")
        return web.json_response({
            "success": True,
            "data": store.search_large_tags_page(query, limit=limit, offset=offset),
        })
    except ValueError as error:
        return error_response(error)
    except (OSError, sqlite3.Error) as error:
        return error_response(error, 500)


@protected_route("post", "/bpi/large/enabled")
async def set_large_dictionary_enabled(request):
    try:
        payload = await _read_json(request)
        if not isinstance(payload, dict) or "enabled" not in payload:
            raise ValueError("缺少 enabled 字段")
        result = store.set_large_dictionary_enabled(payload["enabled"])
        return web.json_response({"success": True, "data": result})
    except (ValueError, web.HTTPBadRequest) as error:
        return error_response(error)
    except OSError as error:
        return error_response(error, 500)


@protected_route("post", "/bpi/tags")
async def save_tag(request):
    try:
        value = await _read_json(request)
        tag, replaced = store.upsert(value)
        return web.json_response({"success": True, "data": tag, "replaced": replaced})
    except (ValueError, web.HTTPBadRequest) as error:
        return error_response(error)
    except OSError as error:
        return error_response(error, 500)


@protected_route("delete", "/bpi/tags/{english}")
async def delete_tag(request):
    try:
        deleted = store.delete(request.match_info["english"])
        return web.json_response({"success": True, "deleted": deleted})
    except (OSError, ValueError) as error:
        return error_response(error, 500)


@protected_route("get", "/bpi/export")
async def export_dictionary(_request):
    try:
        snapshot = store.snapshot()
        return web.json_response({"schema_version": snapshot["schema_version"], "tags": snapshot["user"]})
    except (OSError, ValueError) as error:
        return error_response(error, 500)


@protected_route("post", "/bpi/import")
async def import_dictionary(request):
    try:
        payload = await _read_json(request)
        values = payload.get("tags", []) if isinstance(payload, dict) else []
        mode = payload.get("mode", "overwrite") if isinstance(payload, dict) else "overwrite"
        result = store.import_tags(values, mode=mode)
        return web.json_response({"success": True, "data": result})
    except (ValueError, web.HTTPBadRequest) as error:
        return error_response(error)
    except OSError as error:
        return error_response(error, 500)


@protected_route("post", "/bpi/tags/bulk-update")
async def bulk_update_tags(request):
    try:
        payload = await _read_json(request)
        english_values = payload.get("english", []) if isinstance(payload, dict) else []
        updates = payload.get("updates", {}) if isinstance(payload, dict) else {}
        result = store.update_many(english_values, updates)
        return web.json_response({"success": True, "data": result})
    except (ValueError, web.HTTPBadRequest) as error:
        return error_response(error)
    except OSError as error:
        return error_response(error, 500)


@protected_route("post", "/bpi/packs/import")
async def import_dictionary_pack(request):
    try:
        payload = await _read_json(request)
        overwrite = bool(payload.get("overwrite", False)) if isinstance(payload, dict) else False
        pack_payload = payload.get("payload", payload) if isinstance(payload, dict) else payload
        result = store.import_pack(pack_payload, overwrite=overwrite)
        return web.json_response({"success": True, "data": result})
    except (ValueError, web.HTTPBadRequest) as error:
        return error_response(error)
    except OSError as error:
        return error_response(error, 500)


@protected_route("post", "/bpi/packs/{pack_id}/enabled")
async def set_dictionary_pack_enabled(request):
    try:
        payload = await _read_json(request)
        if not isinstance(payload, dict) or "enabled" not in payload:
            raise ValueError("缺少 enabled 字段")
        result = store.set_pack_enabled(request.match_info["pack_id"], payload["enabled"])
        return web.json_response({"success": True, "data": result})
    except (ValueError, web.HTTPBadRequest) as error:
        return error_response(error)
    except OSError as error:
        return error_response(error, 500)


@protected_route("get", "/bpi/packs/{pack_id}/export")
async def export_dictionary_pack(request):
    try:
        return web.json_response(store.export_pack(request.match_info["pack_id"]))
    except ValueError as error:
        return error_response(error, 404)
    except OSError as error:
        return error_response(error, 500)


@protected_route("delete", "/bpi/packs/{pack_id}")
async def delete_dictionary_pack(request):
    try:
        result = store.delete_pack(request.match_info["pack_id"])
        return web.json_response({"success": True, "data": result})
    except ValueError as error:
        return error_response(error)
    except OSError as error:
        return error_response(error, 500)


# ---------------------------------------------------------------------------
# 上游输入门
#
# 节点接到上游 STRING 时不直接放行，而是把文本交给前端，然后挂起等待确认。
# 挂起靠 async 节点函数：只要协程不返回，执行器就会把该节点标为 pending
# 并阻塞下游（execution.py 的 pending_async_nodes）。future 由下面的本地路由
# 唤醒，唤醒发生在主线程（aiohttp），所以一律走 call_soon_threadsafe。
# ---------------------------------------------------------------------------

UPSTREAM_ARRIVED_EVENT = "bpi/upstream-arrived"
# 前端没有接管时（无浏览器、API 调用）的兜底时限，超时后按透传放行
_UPSTREAM_HANDOFF_TIMEOUT = 20.0
# 前端已接管后的最长等待，避免挂起的任务永久占用执行线程
_UPSTREAM_WAIT_TIMEOUT = 3600.0
_UPSTREAM_POLL_INTERVAL = 0.5


class UpstreamGate:
    """按节点 id 保存一次挂起，future 只能被本地路由唤醒。"""

    def __init__(self, handoff_timeout=_UPSTREAM_HANDOFF_TIMEOUT, wait_timeout=_UPSTREAM_WAIT_TIMEOUT):
        self.handoff_timeout = handoff_timeout
        self.wait_timeout = wait_timeout
        self.pending = {}

    def open(self, node_id, prompt_id, text):
        loop = asyncio.get_running_loop()
        future = loop.create_future()
        self.pending[node_id] = {
            "future": future,
            "loop": loop,
            "prompt_id": prompt_id,
            "text": text,
            "deadline": time.monotonic() + self.handoff_timeout,
        }
        return future

    def _entry(self, node_id, prompt_id):
        entry = self.pending.get(node_id)
        if entry is None:
            return None
        if prompt_id and entry["prompt_id"] and entry["prompt_id"] != prompt_id:
            return None
        return entry

    def ack(self, node_id, prompt_id=None):
        """前端已接管，把时限放宽到等待用户确认。"""
        entry = self._entry(node_id, prompt_id)
        if entry is None:
            return False
        entry["deadline"] = time.monotonic() + self.wait_timeout
        return True

    def release(self, node_id, prompt_id=None, text=None, cancelled=False):
        entry = self._entry(node_id, prompt_id)
        if entry is None:
            return False
        del self.pending[node_id]
        future = entry["future"]
        upstream_text = entry["text"]
        result = text if isinstance(text, str) else upstream_text

        def resolve():
            if future.done():
                return
            if cancelled:
                future.set_exception(model_management.InterruptProcessingException())
            else:
                future.set_result(result)

        entry["loop"].call_soon_threadsafe(resolve)
        return True

    def drop(self, node_id):
        entry = self.pending.pop(node_id, None)
        if entry is None:
            return
        future = entry["future"]

        def resolve():
            if not future.done():
                future.set_result(None)

        entry["loop"].call_soon_threadsafe(resolve)

    async def wait(self, node_id, future):
        """等到前端放行；返回 None 表示无人接管，调用方按透传处理。"""
        while True:
            if model_management.processing_interrupted():
                self.drop(node_id)
                raise model_management.InterruptProcessingException()
            entry = self.pending.get(node_id)
            if entry is None:
                return None
            remaining = entry["deadline"] - time.monotonic()
            if remaining <= 0:
                self.drop(node_id)
                # 告诉前端「这次没等到接管，已经按原文放行」，避免静默失败
                try:
                    PromptServer.instance.send_sync("bpi/upstream-timeout", {"node_id": node_id})
                except Exception:
                    pass
                return None
            try:
                return await asyncio.wait_for(
                    asyncio.shield(future), timeout=min(remaining, _UPSTREAM_POLL_INTERVAL)
                )
            except asyncio.TimeoutError:
                continue


upstream_settings = UpstreamSettings()
upstream_gate = UpstreamGate(handoff_timeout=upstream_settings.timeout())


def current_prompt_id():
    try:
        from comfy_execution.utils import get_executing_context

        context = get_executing_context()
    except Exception:
        return None
    return getattr(context, "prompt_id", None)


def announce_upstream(node_id, text):
    PromptServer.instance.send_sync(UPSTREAM_ARRIVED_EVENT, {"node_id": node_id, "text": text})


async def _read_node_payload(request):
    payload = await _read_json(request)
    return str(payload.get("node_id") or ""), payload.get("prompt_id"), payload.get("text")


@protected_route("get", "/bpi/upstream/config")
async def get_upstream_config(_request):
    return web.json_response({"success": True, "data": upstream_settings.config()})


@protected_route("post", "/bpi/upstream/config")
async def save_upstream_config(request):
    try:
        saved = upstream_settings.save(await _read_json(request, _MAX_ASSISTANT_JSON_BYTES))
        # 立刻生效，不用重启
        upstream_gate.handoff_timeout = saved["timeout_seconds"]
        return web.json_response({"success": True, "data": saved})
    except (ValueError, web.HTTPBadRequest) as error:
        return error_response(error)


@protected_route("post", "/bpi/upstream/ack")
async def ack_upstream(request):
    node_id, prompt_id, _ = await _read_node_payload(request)
    return web.json_response({"success": upstream_gate.ack(node_id, prompt_id)})


@protected_route("post", "/bpi/upstream/resume")
async def resume_upstream(request):
    node_id, prompt_id, text = await _read_node_payload(request)
    success = upstream_gate.release(node_id, prompt_id, text=text)
    return web.json_response({"success": success})


@protected_route("post", "/bpi/upstream/cancel")
async def cancel_upstream(request):
    node_id, prompt_id, _ = await _read_node_payload(request)
    success = upstream_gate.release(node_id, prompt_id, cancelled=True)
    return web.json_response({"success": success})


# ---------------------------------------------------------------------------
# 收藏的提示词：元数据与配图都在 ComfyUI 用户目录，插件仓库不携带。
# ---------------------------------------------------------------------------

saved_prompt_store = SavedPromptStore()
library_store = LibraryStore()
rule_preset_store = RulePresetStore()
greeting_store = GreetingStore()
# multipart 正文 = 文本字段 + 一张可选图片（图片本身最大 5 MB）
_MAX_SAVED_PROMPT_BYTES = MAX_IMAGE_BYTES + 512 * 1024


@protected_route("get", "/bpi/saved-prompts")
async def list_saved_prompts(_request):
    return web.json_response({"success": True, "data": saved_prompt_store.list_prompts()})


async def _read_saved_prompt_form(request):
    """收藏表单：文本字段 + 一张可选图片 + 若干个 models（每个模型一个同名字段）。"""
    form = {"name": None, "text": None, "note": None, "image_bytes": None, "models": []}
    reader = await request.multipart()
    async for part in reader:
        if part.name == "image":
            form["image_bytes"] = await part.read(decode=False)
        elif part.name == "name":
            form["name"] = await part.text()
        elif part.name == "text":
            form["text"] = await part.text()
        elif part.name == "note":
            form["note"] = await part.text()
        elif part.name == "models":
            # 脏数据（非字符串、重复…）交给 store 的清洗逻辑兜底
            form["models"].append(await part.text())
    return form


@protected_route("post", "/bpi/saved-prompts")
async def create_saved_prompt(request):
    if request.content_length is not None and request.content_length > _MAX_SAVED_PROMPT_BYTES:
        return error_response("收藏内容过大（图片最大 5 MB）", 413)
    try:
        form = await _read_saved_prompt_form(request)
    except (ValueError, web.HTTPException) as error:
        return error_response(f"读取表单失败：{error}")
    try:
        entry = saved_prompt_store.create_prompt(
            form["name"], form["text"], note=form["note"],
            image_bytes=form["image_bytes"], models=form["models"],
        )
        return web.json_response({"success": True, "data": entry})
    except ValueError as error:
        return error_response(error)


@protected_route("post", "/bpi/saved-prompts/{prompt_id}")
async def update_saved_prompt(request):
    if request.content_length is not None and request.content_length > _MAX_SAVED_PROMPT_BYTES:
        return error_response("收藏内容过大（图片最大 5 MB）", 413)
    try:
        form = await _read_saved_prompt_form(request)
    except (ValueError, web.HTTPException) as error:
        return error_response(f"读取表单失败：{error}")
    try:
        entry = saved_prompt_store.update_prompt(
            request.match_info["prompt_id"], form["name"], form["text"],
            note=form["note"], image_bytes=form["image_bytes"], models=form["models"],
        )
        return web.json_response({"success": True, "data": entry})
    except ValueError as error:
        return error_response(error, 404)


@protected_route("delete", "/bpi/saved-prompts/{prompt_id}")
async def delete_saved_prompt(request):
    try:
        remaining = saved_prompt_store.delete_prompt(request.match_info["prompt_id"])
        return web.json_response({"success": True, "data": {"remaining": remaining}})
    except ValueError as error:
        return error_response(error, 404)


# 图片用 <img> 加载，自定义请求头带不进去，所以这里只做同源检查、不走会话令牌。
@PromptServer.instance.routes.get("/bpi/saved-prompts/{prompt_id}/image")
async def saved_prompt_image(request):
    if not _same_origin(request):
        return error_response("拒绝跨源请求", 403)
    try:
        path = saved_prompt_store.image_path(request.match_info["prompt_id"])
    except ValueError as error:
        return error_response(error, 404)
    return web.FileResponse(path, headers={"Cache-Control": "private, max-age=3600"})


# ---------------------------------------------------------------------------
# 收藏库（树结构）：一个条目一个目录，目录名 = 名称，缩略图与目录同名。
# 顺序与父子关系由 library/index.json 当缓存，打开面板不扫目录。
# ---------------------------------------------------------------------------

_LIBRARY_MAX_BYTES = MAX_IMAGE_BYTES + 512 * 1024


async def _read_library_form(request):
    form = {"kind": None, "name": None, "text": None, "note": None, "parent": None,
            "image_bytes": None, "remove_image": False, "models": [], "color": None}
    reader = await request.multipart()
    async for part in reader:
        if part.name == "image":
            form["image_bytes"] = await part.read(decode=False)
        elif part.name == "kind":
            form["kind"] = await part.text()
        elif part.name == "name":
            form["name"] = await part.text()
        elif part.name == "text":
            form["text"] = await part.text()
        elif part.name == "note":
            form["note"] = await part.text()
        elif part.name == "parent":
            value = (await part.text()).strip()
            form["parent"] = value or None
        elif part.name == "remove_image":
            form["remove_image"] = (await part.text()).strip() == "1"
        elif part.name == "color":
            form["color"] = await part.text()
        elif part.name == "models":
            form["models"].append(await part.text())
    return form


@protected_route("get", "/bpi/library")
async def list_library(_request):
    return web.json_response({"success": True, "data": library_store.tree()})


@protected_route("post", "/bpi/library")
async def create_library_item(request):
    if request.content_length is not None and request.content_length > _LIBRARY_MAX_BYTES:
        return error_response("收藏内容过大（图片最大 5 MB）", 413)
    try:
        form = await _read_library_form(request)
    except (ValueError, web.HTTPException) as error:
        return error_response(f"读取表单失败：{error}")
    try:
        item = library_store.create(
            form["kind"], form["name"], text=form["text"], note=form["note"],
            models=form["models"], image_bytes=form["image_bytes"], parent=form["parent"],
            color=form["color"],
        )
        return web.json_response({"success": True, "data": item})
    except ValueError as error:
        return error_response(error)


# 放在 {item_id} 之前注册，否则 "rebuild" 会被当成条目 id
@protected_route("post", "/bpi/library/rebuild")
async def rebuild_library(_request):
    return web.json_response({"success": True, "data": {"items": library_store.rebuild()}})


@protected_route("post", "/bpi/library/import-legacy")
async def import_legacy_library(_request):
    result = library_store.import_legacy(saved_prompt_store.list_prompts(), saved_prompt_store.store_dir)
    return web.json_response({"success": True, "data": result})


@protected_route("post", "/bpi/library/{item_id}")
async def update_library_item(request):
    if request.content_length is not None and request.content_length > _LIBRARY_MAX_BYTES:
        return error_response("收藏内容过大（图片最大 5 MB）", 413)
    try:
        form = await _read_library_form(request)
    except (ValueError, web.HTTPException) as error:
        return error_response(f"读取表单失败：{error}")
    try:
        item = library_store.update(
            request.match_info["item_id"], name=form["name"], text=form["text"],
            note=form["note"], models=form["models"], image_bytes=form["image_bytes"],
            remove_image=form["remove_image"], color=form["color"],
        )
        return web.json_response({"success": True, "data": item})
    except KeyError:
        return error_response("条目不存在", 404)
    except ValueError as error:
        return error_response(error)


@protected_route("delete", "/bpi/library/{item_id}")
async def delete_library_item(request):
    try:
        remaining = library_store.delete(request.match_info["item_id"])
        return web.json_response({"success": True, "data": {"remaining": remaining}})
    except KeyError:
        return error_response("条目不存在", 404)


@protected_route("post", "/bpi/library/{item_id}/move")
async def move_library_item(request):
    try:
        payload = await request.json()
    except (ValueError, web.HTTPException):
        return error_response("请求体必须是 JSON")
    try:
        item = library_store.move(
            request.match_info["item_id"],
            parent=(payload.get("parent") or None),
            index=payload.get("index"),
        )
        return web.json_response({"success": True, "data": item})
    except KeyError:
        return error_response("条目不存在", 404)
    except ValueError as error:
        return error_response(error)


# 图片用 <img> 加载，自定义请求头带不进去，所以只做同源检查、不走会话令牌。
@PromptServer.instance.routes.get("/bpi/library/{item_id}/image")
async def library_item_image(request):
    if not _same_origin(request):
        return error_response("拒绝跨源请求", 403)
    try:
        path = library_store.image_path(request.match_info["item_id"])
    except (KeyError, ValueError):
        return error_response("配图不存在", 404)
    return web.FileResponse(path, headers={"Cache-Control": "private, max-age=3600"})


# ---------------------------------------------------------------------------
# AI 规则预设：一套规则一个 json 文件，按后端分目录（data/rule_presets/<backend>/<name>.json）
# ---------------------------------------------------------------------------

@protected_route("get", "/bpi/rule-presets")
async def list_rule_presets(request):
    backend = request.query.get("backend", "openai")
    return web.json_response({"success": True, "data": rule_preset_store.list_presets(backend)})


@protected_route("post", "/bpi/rule-presets")
async def save_rule_preset(request):
    try:
        payload = await request.json()
    except (ValueError, web.HTTPException):
        return error_response("请求体必须是 JSON")
    try:
        saved = rule_preset_store.save_preset(payload.get("backend"), payload.get("name"), payload.get("rules"))
        return web.json_response({"success": True, "data": saved})
    except ValueError as error:
        return error_response(error)


@protected_route("delete", "/bpi/rule-presets/{name}")
async def delete_rule_preset(request):
    backend = request.query.get("backend", "openai")
    try:
        result = rule_preset_store.delete_preset(backend, request.match_info["name"])
        return web.json_response({"success": True, "data": result})
    except FileNotFoundError:
        return error_response("预设不存在", 404)
    except ValueError as error:
        return error_response(error)


@protected_route("get", "/bpi/saved-prompts/export")
async def export_saved_prompts(_request):
    return web.json_response({"success": True, "data": saved_prompt_store.export_bundle()})


@protected_route("post", "/bpi/saved-prompts/import")
async def import_saved_prompts(request):
    try:
        payload = await _read_json(request)
        result = saved_prompt_store.import_bundle(payload)
        return web.json_response({"success": True, "data": result})
    except ValueError as error:
        return error_response(error)


# ---------------------------------------------------------------------------
# 模型名：给收藏弹窗的「适合模型」做自动补全
# ---------------------------------------------------------------------------

# 只取和提示词适配性有关的几类，别的（vae / upscale / controlnet…）混进来只会干扰补全
_MODEL_FOLDERS = ("checkpoints", "diffusion_models", "loras", "embeddings", "text_encoders")
_MAX_MODEL_NAMES = 3000


def collect_model_names():
    try:
        import folder_paths
    except ImportError:
        return []
    items = []
    seen = set()
    for folder in _MODEL_FOLDERS:
        try:
            filenames = folder_paths.get_filename_list(folder)
        except Exception:
            continue
        for filename in filenames:
            # 子目录里的模型保留目录前缀（同一个系列往往靠目录名区分），只去掉扩展名
            label = os.path.splitext(filename.replace("\\", "/"))[0]
            if not label:
                continue
            marker = (label.casefold(), folder)
            if marker in seen:
                continue
            seen.add(marker)
            items.append({"name": label, "kind": folder})
            if len(items) >= _MAX_MODEL_NAMES:
                return sorted(items, key=lambda item: item["name"].casefold())
    return sorted(items, key=lambda item: item["name"].casefold())


@protected_route("get", "/bpi/model-names")
async def list_model_names(_request):
    # 首次调用要遍历 models 目录，放到线程里免得卡住事件循环
    return web.json_response({"success": True, "data": await asyncio.to_thread(collect_model_names)})


# ---------------------------------------------------------------------------
# 重复检查：节点上输入一变就要立刻提示，和节点执行走同一个 find_duplicates
# ---------------------------------------------------------------------------


@protected_route("post", "/bpi/duplicate-check")
async def check_duplicate_tags(request):
    try:
        payload = await _read_json(request)
    except (ValueError, web.HTTPBadRequest) as error:
        return error_response(error)
    report = find_duplicates(payload.get("text") or "")
    return web.json_response(
        {"success": True, "data": {"count": report["extra"], "terms": report["terms"]}},
        headers={"Cache-Control": "no-store"},
    )
