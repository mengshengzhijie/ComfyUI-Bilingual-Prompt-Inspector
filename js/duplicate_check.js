import { app } from "../../scripts/app.js";
import { checkDuplicateTags, t } from "./bpi_shared.js";

const NODE_NAME = "DuplicateChecker";
const STYLE_ID = "bpi-duplicate-check-style";
const PILL_HEIGHT = 26;
const REFRESH_DELAY = 250;
// 半透明橙：叠在画布上，亮色深色主题都能用，也不用去猜当前主题
const AMBER_TINT = "rgba(214,158,46,0.14)";
// 控件底色再浓一档：它是不透明的深灰 / 浅灰底，14% 的橙压上去基本看不出来，
// 要重一点才能跟染过色的节点背景接上，不然就是黄底里嵌一条冷灰。
const AMBER_WIDGET_TINT = "rgba(214,158,46,0.22)";

function injectStyles() {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = [
    // holder 才是交给画布的 widget 元素：节点拖大时它被拉伸，胶囊自己锁死高度不跟着变
    `.bpi-dup-holder{display:flex;flex-direction:column;align-items:stretch;justify-content:flex-start;width:100%;min-height:${PILL_HEIGHT}px;overflow:hidden}`,
    `.bpi-dup-pill{display:inline-flex;align-items:center;gap:6px;cursor:pointer;padding:3px 10px;border-radius:999px;font-size:12px;line-height:1.5;height:${PILL_HEIGHT}px;box-sizing:border-box;flex:none;max-width:100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}`,
    ".bpi-dup-pill .bpi-dup-dot{width:7px;height:7px;border-radius:50%;flex:none}",
    ".bpi-dup-pill .bpi-dup-text{overflow:hidden;text-overflow:ellipsis}",
    ".bpi-dup-pill.bpi-dup-warn{background:rgba(214,158,46,.18);color:#8a5a00}",
    ".bpi-dup-pill.bpi-dup-warn .bpi-dup-dot{background:#8a5a00}",
    ".bpi-dup-pill.bpi-dup-idle{background:rgba(128,128,128,.14);opacity:.75}",
    ".dark-theme .bpi-dup-pill.bpi-dup-warn{color:#e8b85c}",
    ".dark-theme .bpi-dup-pill.bpi-dup-warn .bpi-dup-dot{background:#e8b85c}",
    // 胶囊右侧的展开箭头：只在有重复时出现
    ".bpi-dup-row{display:flex;align-items:center;gap:6px;width:100%;min-width:0}",
    ".bpi-dup-arrow{margin-left:auto;flex:none;font-size:9px;color:inherit;opacity:.85;padding-left:2px}",
    ".bpi-dup-list{display:flex;flex-direction:column;gap:1px;margin-top:4px;overflow-y:auto;font-size:11px;line-height:1.7}",
    ".bpi-dup-list[hidden]{display:none}",
    ".bpi-dup-item{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:0 6px;border-radius:4px;background:rgba(214,158,46,.10)}",
    // 按次数换色相：琥珀 → 紫 → 红棕。不用绿色（看着像「没问题」），也不用亮蓝（在黄底上跳）
    ".bpi-dup-item.bpi-dup-twice{background:rgba(214,158,46,.18)}",
    ".bpi-dup-item.bpi-dup-thrice{background:rgba(148,118,214,.22)}",
    ".bpi-dup-item.bpi-dup-many{background:rgba(196,84,48,.24)}",
    ".bpi-dup-item.bpi-dup-many .bpi-dup-times{color:#8a3a08;font-weight:700}",
    ".dark-theme .bpi-dup-item.bpi-dup-twice{background:rgba(232,184,92,.22)}",
    ".dark-theme .bpi-dup-item.bpi-dup-thrice{background:rgba(168,142,240,.24)}",
    ".dark-theme .bpi-dup-item.bpi-dup-many{background:rgba(255,124,84,.26)}",
    ".dark-theme .bpi-dup-item.bpi-dup-many .bpi-dup-times{color:#ffb98a}",
    ".bpi-dup-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
    ".bpi-dup-times{flex:none;color:#8a5a00}",
    ".dark-theme .bpi-dup-times{color:#e8b85c}",
  ].join("");
  document.head.appendChild(style);
}

function upstreamWidget(node) {
  const linkId = node?.inputs?.[0]?.link;
  if (linkId == null) return null;
  const graph = app.graph;
  const links = graph?.links;
  const info = Array.isArray(links) ? links[linkId] : links?.[linkId];
  if (!info) return null;
  const origin = (graph?._nodes ?? []).find((item) => String(item.id) === String(info.origin_id));
  // 上游节点的文本 widget 是画布上唯一能读到的值；读不到就只靠执行结果更新。
  // 缓存 widget 本身，这样每帧只要读一次 value，不用再遍历整张图。
  return (
    (origin?.widgets ?? []).find((item) => item.name === "text" && typeof item.value === "string") ??
    null
  );
}

const LIST_ROW_HEIGHT = 20;
const LIST_MAX_ROWS = 8;

function listHeight(state) {
  const rows = Math.min(state.terms?.length ?? 0, LIST_MAX_ROWS);
  return rows ? rows * LIST_ROW_HEIGHT + 8 : 0;
}

function renderList(state) {
  state.list.replaceChildren();
  for (const item of state.terms) {
    const row = document.createElement("div");
    const level = item.count >= 4 ? "bpi-dup-many" : item.count === 3 ? "bpi-dup-thrice" : item.count === 2 ? "bpi-dup-twice" : "";
    row.className = `bpi-dup-item${level ? ` ${level}` : ""}`;
    const name = document.createElement("span");
    name.className = "bpi-dup-name";
    name.textContent = item.term ?? "";
    const times = document.createElement("span");
    times.className = "bpi-dup-times";
    times.textContent = item.count > 1 ? `×${item.count}` : "";
    row.append(name, times);
    state.list.appendChild(row);
  }
}

function applyNodeHeight(node) {
  const state = node._duplicateCheck;
  if (!state) return;
  const extra = state.expanded ? listHeight(state) : 0;
  const width = node.size?.[0] ?? 236;
  node.setSize?.([width, (state.baseHeight || 96) + extra]);
  node.onResize?.(node.size);
  node.setDirtyCanvas?.(true, true);
}

function collapseList(node) {
  const state = node._duplicateCheck;
  if (!state?.expanded) return;
  state.expanded = false;
  state.list.hidden = true;
  state.toggle.textContent = "▼";
  applyNodeHeight(node);
}

function toggleList(node) {
  const state = node._duplicateCheck;
  if (!state) return;
  if (state.expanded) {
    collapseList(node);
    return;
  }
  state.baseHeight = node.size?.[1] ?? 96;
  state.expanded = true;
  state.list.hidden = false;
  state.toggle.textContent = "▲";
  applyNodeHeight(node);
}

function setPill(node, text, tone, terms = []) {
  const state = node._duplicateCheck;
  if (!state) return;
  state.pill.className = `bpi-dup-pill ${tone === "warn" ? "bpi-dup-warn" : "bpi-dup-idle"}`;
  state.textNode.textContent = text;
  state.dot.style.display = tone === "warn" ? "" : "none";
  state.pill.title = terms.length
    ? terms.map((item) => (item.count > 1 ? `${item.term}×${item.count}` : item.term)).join("、")
    : "";
}

// 节点染黄的时候，把「只保留第一个」那条控件也染上同一支橙，否则黄底里
// 嵌着一条不透明的冷灰，格外跳。两套渲染都得管：
// - canvas 模式：控件底色来自 BaseWidget 上的 background_color getter（读全局主题
//   常量，没有按控件覆盖的入口），只能在实例上重定义；取消时删掉定义，让原型
//   getter 继续读主题常量，运行时切主题也不会卡在旧颜色上。
// - Nodes 2.0：把控件渲染成 DOM，那张 getter 根本不跑，底色是 bg-input 这个 class，
//   得直接给控件行写 inline background-color。
function setWidgetTint(node, state, warm) {
  const widget = state.keepFirst;
  if (widget && state.warm !== warm) {
    state.warm = warm;
    if (warm) {
      Object.defineProperty(widget, "background_color", {
        configurable: true,
        get: () => AMBER_WIDGET_TINT,
      });
    } else {
      delete widget.background_color;
    }
  }
  // DOM 每次都要同步：首次调用时控件可能还没挂到页面上，节点也可能被 Vue 重建过
  const field = document.querySelector(
    `[data-testid="node-widget"][data-widget-name="keep_first"] [data-part="widget-field"][node-id="${String(node.id)}"]`,
  );
  if (field) field.style.backgroundColor = warm ? AMBER_WIDGET_TINT : "";
}

function applyResult(node, count, terms = []) {
  const state = node._duplicateCheck;
  if (!state) return;
  state.count = count;
  state.terms = Array.isArray(terms) ? terms : [];
  state.toggle.hidden = !(state.connected && count > 0);
  renderList(state);
  // 重复项没了就自动收起，别留一块空白
  if (state.expanded && !state.terms.length) collapseList(node);
  if (!state.connected) {
    setPill(node, t("Waiting for prompt"), "idle");
  } else if (count > 0) {
    setPill(node, t(`Duplicates ${count}`), "warn", terms);
  } else {
    setPill(node, t("No duplicates"), "idle");
  }
  // 节点背景和「只保留第一个」那条控件一起变色，缺一个都显得突兀
  const warm = state.connected && count > 0;
  setWidgetTint(node, state, warm);
  node.bgcolor = warm ? AMBER_TINT : undefined;
  node.setDirtyCanvas?.(true, true);
}

async function runCheck(node, text) {
  const state = node._duplicateCheck;
  if (!state) return;
  const ticket = (state.ticket = (state.ticket ?? 0) + 1);
  try {
    const data = await checkDuplicateTags(text);
    if (state.ticket !== ticket) return;
    applyResult(node, data?.count ?? 0, Array.isArray(data?.terms) ? data.terms : []);
  } catch {
    // 查询失败就保持上一次的状态，别把节点闪成「无重复」误导人
  }
}

function scheduleCheck(node, text) {
  const state = node._duplicateCheck;
  if (!state || text === state.checkedText) return;
  state.checkedText = text;
  clearTimeout(state.timer);
  state.timer = setTimeout(() => runCheck(node, text), REFRESH_DELAY);
}

function syncConnection(node) {
  const state = node._duplicateCheck;
  if (!state) return;
  state.connected = node.inputs?.[0]?.link != null;
  state.source = state.connected ? upstreamWidget(node) : null;
  if (!state.connected) {
    state.checkedText = null;
    applyResult(node, 0, []);
    return;
  }
  const text = state.source?.value;
  if (typeof text !== "string") {
    applyResult(node, 0, []);
    return;
  }
  scheduleCheck(node, text);
}

app.registerExtension({
  name: "ComfyUI.BilingualPromptInspector.DuplicateCheck",
  async beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData.name !== NODE_NAME) return;

    const originalCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      originalCreated?.apply(this, arguments);
      injectStyles();
      // widget.label / input.label 都是直接赋值，不走翻译层，所以这里直接写中文
      const toggle = this.widgets?.find((widget) => widget.name === "keep_first");
      if (toggle) toggle.label = "只保留第一个";
      if (this.inputs?.[0]) this.inputs[0].label = "提示词";
      const holder = document.createElement("div");
      holder.className = "bpi-dup-holder";
      const row = document.createElement("div");
      row.className = "bpi-dup-row";
      const pill = document.createElement("div");
      pill.className = "bpi-dup-pill bpi-dup-idle";
      const dot = document.createElement("span");
      dot.className = "bpi-dup-dot";
      const textNode = document.createElement("span");
      textNode.className = "bpi-dup-text";
      const arrow = document.createElement("span");
      arrow.className = "bpi-dup-arrow";
      arrow.textContent = "▼";
      arrow.hidden = true;
      pill.append(dot, textNode, arrow);
      row.append(pill);
      const list = document.createElement("div");
      list.className = "bpi-dup-list";
      list.hidden = true;
      holder.append(row, list);
      const nodeRef = this;
      pill.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!arrow.hidden) toggleList(nodeRef);
      });
      this._duplicateCheck = {
        pill, dot, textNode, toggle: arrow, list, keepFirst: toggle,
        count: 0, connected: false, expanded: false, warm: false, terms: [], baseHeight: 0,
      };
      try {
        const holdHeight = () => PILL_HEIGHT
          + (this._duplicateCheck?.expanded ? listHeight(this._duplicateCheck) : 0);
        this.addDOMWidget("bpi_duplicate_status", "bpi-duplicate-status", holder, {
          getMinHeight: holdHeight,
          getMaxHeight: holdHeight,
          hideOnZoom: false,
          serialize: false,
        });
      } catch (error) {
        console.error("[DuplicateChecker] Failed to create status pill", error);
        this._duplicateCheck = null;
        return;
      }
      setPill(this, t("Waiting for prompt"), "idle");
      requestAnimationFrame(() => {
        // 胶囊：一行状态加一个开关。等 DOM 布局算完再压尺寸，免得把开关挤没了
        this.setSize?.([236, Math.min(this.size?.[1] ?? 88, 96)]);
        syncConnection(this);
      });
    };

    const originalConnectionsChange = nodeType.prototype.onConnectionsChange;
    nodeType.prototype.onConnectionsChange = function () {
      originalConnectionsChange?.apply(this, arguments);
      syncConnection(this);
    };

    // canvas 模式靠每帧比对上游文本来保持实时；Nodes 2.0 不跑这里，
    // 那种情况下由连线变化与执行结果兜底。
    const originalDrawForeground = nodeType.prototype.onDrawForeground;
    nodeType.prototype.onDrawForeground = function () {
      originalDrawForeground?.apply(this, arguments);
      const state = this._duplicateCheck;
      if (!state?.connected) return;
      const text = state.source?.value;
      if (typeof text === "string") scheduleCheck(this, text);
    };

    const originalExecuted = nodeType.prototype.onExecuted;
    nodeType.prototype.onExecuted = function (message) {
      originalExecuted?.apply(this, arguments);
      const state = this._duplicateCheck;
      if (!state) return;
      state.connected = true;
      state.checkedText = null;
      // 后端 ui 的值会被 execution.py 展开成列表，所以这里取第一个元素
      const counts = message?.duplicate_count;
      const count = Number(Array.isArray(counts) ? counts[0] : counts);
      // ui 里只带了标签名（拿不到次数），包成对象方便和接口返回共用同一套渲染
      const rawTerms = message?.duplicate_terms ?? [];
      const list = (Array.isArray(rawTerms) ? rawTerms : [rawTerms]).map((item) =>
        typeof item === "string" ? { term: item, count: 0 } : item,
      );
      applyResult(this, Number.isFinite(count) ? count : 0, list);
      // 执行结果只带了标签名，没有次数：补一次实时查询，把次数补上
      const text = state.source?.value;
      if (typeof text === "string" && text) {
        state.checkedText = null;
        scheduleCheck(this, text);
      }
    };

    const originalRemoved = nodeType.prototype.onRemoved;
    nodeType.prototype.onRemoved = function () {
      clearTimeout(this._duplicateCheck?.timer);
      this._duplicateCheck = null;
      originalRemoved?.apply(this, arguments);
    };
  },
});
