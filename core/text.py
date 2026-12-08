"""重复检查：切分、归一、去重都在这里，节点执行与前端实时提示共用同一份口径。

规则与前端 js/parser.js 保持一致（splitPrompt / analyzeSegment / normalizeKey），
改任一侧都要同步另一侧，否则节点上显示的重复数会和实际去掉的数量对不上。
"""

import re

# 段与段之间的间隙里只取第一个分隔符本身：段后的空白归下一段自己带（raw 里有前导空白），
# 两边都管就会在删掉中间段时丢掉空格（「standing, sitting」变成「standing,sitting」）。
_GAP_SEPARATOR = re.compile(r"^[ \t]*([,\r\n])")
# 间隙里只有分隔符和空白（比如两个标签之间隔了一个空行）时原样保留，
# 否则说明中间夹着被删掉的段，那点空白是被删段的前导，不能再计入。
_GAP_BLANK = re.compile(r"^[ \t]*[,\r\n][ \t\r\n]*$")
_SPECIAL_SEGMENT = re.compile(r"^<[^>]+>$")
_WEIGHTED = re.compile(r"^\((.+):\s*(-?(?:\d+(?:\.\d*)?|\.\d+))\)$", re.DOTALL)
_WHITESPACE = re.compile(r"\s+")


def strip_emphasis(value):
    current = str(value or "").strip()
    while len(current) >= 2 and _is_pair(current[0], current[-1]):
        current = current[1:-1].strip()
    return current


def _is_pair(open_char, close_char):
    return (
        (open_char == "(" and close_char == ")")
        or (open_char == "[" and close_char == "]")
        or (open_char == "{" and close_char == "}")
    )


def normalize_key(value):
    return _WHITESPACE.sub(" ", str(value or "").strip().lower().replace("_", " "))


def split_prompt(text):
    """按顶层逗号与换行切分；括号里、尖括号里、转义字符后面的分隔符都不算切分点。"""
    value = str(text or "")
    segments = []
    start = 0
    round_depth = 0
    square_depth = 0
    curly_depth = 0
    angle_depth = 0
    escaped = False
    for index, char in enumerate(value):
        if escaped:
            escaped = False
            continue
        if char == "\\":
            escaped = True
            continue
        if char == "<":
            angle_depth += 1
        elif char == ">" and angle_depth > 0:
            angle_depth -= 1
        elif angle_depth == 0:
            if char == "(":
                round_depth += 1
            elif char == ")" and round_depth > 0:
                round_depth -= 1
            elif char == "[":
                square_depth += 1
            elif char == "]" and square_depth > 0:
                square_depth -= 1
            elif char == "{":
                curly_depth += 1
            elif char == "}" and curly_depth > 0:
                curly_depth -= 1
        if (
            round_depth == 0
            and square_depth == 0
            and curly_depth == 0
            and angle_depth == 0
            and char in (",", "\n", "\r")
        ):
            raw = value[start:index]
            if raw.strip():
                segments.append({"raw": raw, "start": start, "end": index})
            start = index + 1
    tail = value[start:]
    if tail.strip():
        segments.append({"raw": tail, "start": start, "end": len(value)})
    return segments


def analyze_segment(raw):
    """剥掉权重与强调括号，得到用来判断重复的词条；纯特殊语法（<lora:...>）原样保留。"""
    display = str(raw or "").strip()
    if not display:
        return None
    if _SPECIAL_SEGMENT.match(display):
        return {"term": display, "syntax": "special"}
    term = display
    weighted = _WEIGHTED.match(display)
    if weighted:
        term = weighted.group(1).strip()
    term = strip_emphasis(term)
    return {
        "term": term,
        "syntax": "operator" if term.upper() in ("BREAK", "AND") else "tag",
    }


def find_duplicates(text):
    """返回重复报告：多余出现几处、重复词条、以及重复段的下标（保留第一次出现）。"""
    value = str(text or "")
    segments = split_prompt(value)
    seen = {}
    order = []
    drop = []
    for index, segment in enumerate(segments):
        info = analyze_segment(segment["raw"])
        if not info or info["syntax"] != "tag":
            continue
        key = normalize_key(info["term"])
        if not key:
            continue
        if key in seen:
            seen[key]["count"] += 1
            drop.append(index)
        else:
            seen[key] = {"term": info["term"], "count": 1}
            order.append(key)
    return {
        "extra": len(drop),
        "terms": [seen[key] for key in order if seen[key]["count"] > 1],
        "drop": drop,
        "segments": segments,
    }


def remove_segments(text, segments, drop):
    """删掉指定段并把剩下的段按原文的连接符接回去，不重写整段提示词的格式。"""
    value = str(text or "")
    doomed = set(drop or ())
    keep = [index for index in range(len(segments)) if index not in doomed]
    if not keep:
        return ""
    parts = []
    previous_end = None
    for index in keep:
        segment = segments[index]
        if previous_end is None:
            parts.append(segment["raw"].strip())
        else:
            gap = value[previous_end:segment["start"]]
            if _GAP_BLANK.match(gap):
                # 只去掉首尾的空格，换行要留着（段落之间的空行是有意义的）
                parts.append(gap.strip(" \t") or ",")
            else:
                matched = _GAP_SEPARATOR.match(gap)
                parts.append(matched.group(1) if matched else ",")
            parts.append(segment["raw"])
        previous_end = segment["end"]
    return "".join(parts)


def dedupe_prompt(text):
    """只保留第一次出现的标签，返回去重后的文本。"""
    value = str(text or "")
    report = find_duplicates(value)
    if not report["drop"]:
        return value
    return remove_segments(value, report["segments"], report["drop"])


def format_duplicates(report):
    """重复项预览：一行一个「词条 ×次数」，没有重复时给空串。"""
    return "\n".join(f"{item['term']} ×{item['count']}" for item in report["terms"])


# 词库页「提示词优化」：模型按约定回两行「分类: …」「中文名: …」，这里负责把
# 两行拆出来。模型偶尔不听话（包代码块、给分类套引号、只回一行），都在这兜住。
_FENCE = re.compile(r"^```[a-zA-Z]*\s*([\s\S]*?)\s*```$")
_CATEGORY_LINE = re.compile(r"^\s*[-*]?\s*(?:分类|category)\s*[:：]\s*(.+?)\s*$", re.IGNORECASE | re.MULTILINE)
_CATEGORY_CHINESE_LINE = re.compile(
    r"^\s*[-*]?\s*(?:中文名|中文|chinese(?:\s*name)?)\s*[:：]\s*(.+?)\s*$", re.IGNORECASE | re.MULTILINE
)
_FIELD_TRIM = "\"'“”‘’`。.，,；;、"
# 「未分类」「自定义」都不是结论：模型这么回等于没判断，交给用户手动处理
_EMPTY_CATEGORIES = frozenset({"", "未分类", "Uncategorized", "uncategorized", "自定义"})


def _clean_category_field(value, limit):
    return str(value or "").strip().strip(_FIELD_TRIM)[:limit].strip()


def parse_category_result(value, categories=()):
    """把模型返回的两行文本解析成 {category, chinese}。

    只回一行时，能对上现有分类、或者是 8 个字以内的短词，就当分类用；对不上就抛错，
    把原样返回带出去给人看，别硬猜一个分类写进词库。
    """
    text = str(value or "").strip()
    fenced = _FENCE.fullmatch(text)
    if fenced:
        text = fenced.group(1).strip()
    category_match = _CATEGORY_LINE.search(text)
    chinese_match = _CATEGORY_CHINESE_LINE.search(text)
    category = _clean_category_field(category_match.group(1), 20) if category_match else ""
    chinese = _clean_category_field(chinese_match.group(1), 30) if chinese_match else ""
    if not category:
        first_line = _clean_category_field(text.splitlines()[0] if text else "", 20)
        if first_line and (first_line in categories or len(first_line) <= 8):
            category = first_line
    if category in _EMPTY_CATEGORIES:
        raise ValueError(f"模型没有给出有效分类，返回内容：{text[:200]}")
    return {"category": category, "chinese": chinese}


# 分类名里的括号多是补充说明（「背景与环境（Background）」），比对时先摘掉
_PAREN_NOTE = re.compile(r"[（(][^）)]*[）)]")


def normalize_category_name(value):
    """分类名归一：摘掉括号说明、去掉空白、统一大小写。只为比对，不写回词库。"""
    text = _PAREN_NOTE.sub("", str(value or ""))
    return re.sub(r"\s+", "", text).casefold()


def match_category(value, whitelist):
    """把 AI 给的分类对上白名单里的写法；对不上返回空串。

    允许写法差异：一方是另一方的子串就算同一类（「背景」→「背景与环境」），取匹配到
    的最长那一项；精确同名优先，所以「人物」和「人物数量」都在清单里时不会串。
    单字不参与这种模糊匹配 —— 「光」能匹配太多东西。
    """
    target = normalize_category_name(value)
    if not target:
        return ""
    best = ""
    best_length = 0
    for name in whitelist or ():
        candidate = normalize_category_name(name)
        if not candidate:
            continue
        if candidate == target:
            return name
        if len(candidate) < 2 or len(target) < 2:
            continue
        if (candidate in target or target in candidate) and len(candidate) > best_length:
            best = name
            best_length = len(candidate)
    return best
