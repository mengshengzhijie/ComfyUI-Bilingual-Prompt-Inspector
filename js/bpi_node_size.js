// 节点尺寸与高度管理：从主文件 createPanel 闭包里拆出来的 12 个函数。
// 每个节点一份（createPanel 里调用），state / node 从 store 取，6 个 DOM 从 refs 取；
// render 必须走 store.hooks.render()，不能提前解构 —— hooks 是在 createPanel 后半段才 bind 的。
import { app } from "../../scripts/app.js";
import { inspectorNodeTargetHeight } from "./dictionary_tools.js";
import { setTitle } from "./bpi_shared.js";
import { COLLAPSED_NODE_MIN_HEIGHT } from "./bpi_store.js";

// 开启适应高度时，节点在「刚好包住面板」之外再多留的高度 —— 等于用户手动往下拖了
// 一小格，让面板不贴着节点下边缘。只加给节点，不加给面板（--bpi-fill-height 与
// getMaxHeight 仍用测量原值），所以滚动范围和插件信息的位置都不变。
const FILL_NODE_EXTRA_HEIGHT = 20;

export function createNodeSize({ store, refs, persistPreferences }) {
  const { state, node } = store;
  const { panel, englishSection, englishEditor, englishTokenView, fillSwitch, fillSwitchRow } = refs;
  let clampFrame = null;
  // 最近一次算出的目标节点高度。onResize 的回弹只用这个缓存值，绝不重新测量 ——
  // 测量里有 getComputedStyle / offsetHeight，一旦它随节点高度有一两像素的漂移，
  // onResize → setSize → onResize 的闭环就会把它逐帧累加，变成匀速无限下长。
  let fillTarget = 0;

  const autoFitGreenArea = (target, minimum) => {
    if (!target || target.classList.contains("bpi-hidden")) return;
    // 适应高度模式下高度交给 flex；这里再写死 height 会把刚放开的上限又按回去
    if (state.fillHeight) {
      target.style.height = "";
      // 英文区自己不再滚动：fill 下它是 flex:none、高度就是内容高，滚动交给
      // .bpi-panel（右边那一条），插件信息才会落在滚动区底部。
      target.style.overflowY = "hidden";
      growNodeForFill();
      return;
    }
    const maximum = 360;
    target.style.height = "auto";
    const height = Math.max(minimum, Math.min(maximum, Math.ceil(target.scrollHeight + 2)));
    target.style.height = `${height}px`;
    target.style.overflowY = target.scrollHeight > height + 1 ? "auto" : "hidden";
  };
  const hasNodeSize = () => Number.isFinite(Number(node.size?.[0])) && Number.isFinite(Number(node.size?.[1]));
  const resizeCornerHit = (elementValue, event) => {
    const bounds = elementValue.getBoundingClientRect();
    return bounds.right - event.clientX <= 24 && bounds.bottom - event.clientY <= 24;
  };
  const resolveDeepestWidget = (widget) => {
    if (typeof widget?.resolveDeepest !== "function") return widget ?? null;
    try {
      return widget.resolveDeepest()?.widget ?? widget;
    } catch {
      return widget;
    }
  };
  const applyEnglishEditorHeight = (height) => {
    const value = Math.max(84, Math.min(420, Math.round(Number(height) || 0)));
    englishEditor.style.height = `${value}px`;
    return value;
  };
  const startManualResize = (kind, target, event) => {
    if (event.button !== 0 || !resizeCornerHit(target, event)) return;
    state.manualResize = {
      kind,
      target,
      startHeight: target.offsetHeight,
      startNodeHeight: Number(node.size?.[1]) || 0,
    };
  };
  const finishManualResize = () => {
    const resize = state.manualResize;
    if (!resize) return;
    state.manualResize = null;
    requestAnimationFrame(() => {
      if (!resize.target?.isConnected) return;
      if (resize.kind === "english") {
        const height = applyEnglishEditorHeight(resize.target.offsetHeight);
        const delta = height - resize.startHeight;
        state.preferences = { ...state.preferences, englishInputHeight: height };
        persistPreferences();
        if (hasNodeSize() && Math.abs(delta) > 0.5) {
          node.setSize?.([node.size[0], Math.max(COLLAPSED_NODE_MIN_HEIGHT, resize.startNodeHeight + delta)]);
        }
      }
      node.graph?.change?.();
      node.graph?.setDirtyCanvas?.(true, true);
      app.graph?.setDirtyCanvas?.(true, true);
    });
  };
  // 这两行是原块里的副作用，必须留在工厂内、且排在 finishManualResize 定义之后
  state.windowPointerUp = finishManualResize;
  window.addEventListener("pointerup", state.windowPointerUp, true);
  const measureCollapsedWidgetHeight = () => {
    const styles = getComputedStyle(panel);
    const pixels = (name) => Number.parseFloat(styles.getPropertyValue(name)) || 0;
    // 底部快捷输入区是后加的，这里用选择器取高度，避免引用尚未初始化的常量
    const quickHeight = panel.querySelector(".bpi-quick-section")?.offsetHeight ?? 0;
    const height = englishSection.offsetHeight
      + quickHeight
      + pixels("padding-top")
      + pixels("padding-bottom")
      + pixels("border-top-width")
      + pixels("border-bottom-width")
      + pixels("row-gap");
    return Math.max(280, Math.min(620, Math.ceil(height + 1)));
  };
  // 「节点顶部 → 面板顶部」的稳定基线 = text 控件位置 + 它的内容高 + 上下外边距。
  // text 控件已被 computeSize 钉成固定行，这里量 scrollHeight 不会再触发
  // 「节点越高 → 文本框可用空间越大 → scrollHeight 越大 → computedHeight 再涨」
  // 那个只增不减的反馈环（拆这段逻辑之前实测过，每写一次值节点 +10px、永不回缩）。
  // 绝不能直接读 bilingual_inspector.y —— 那是 ComfyUI arrange 从 text.computedHeight
  // 派生出来的，正好落在上面那个反馈环里。
  const nodeBaseHeight = () => {
    const textWidget = node.widgets?.find((widget) => widget.name === "text");
    if (textWidget?.element) {
      const element = textWidget.element;
      const previousHeight = element.style.height;
      element.style.height = "auto";
      const natural = element.scrollHeight;
      element.style.height = previousHeight;
      const top = Number.isFinite(textWidget.y) && textWidget.y >= 0 ? textWidget.y : 26;
      const margin = Math.max(0, Number(textWidget.margin) || 0);
      if (Number.isFinite(natural) && natural > 0) {
        state.nodeBaseHeight = top + natural + margin * 2;
      }
    }
    return state.nodeBaseHeight ?? 96;
  };
  // 量出「英文标签区完整铺开」时面板整体需要的高度。
  // fill 下 englishSection / tokenView 都是 flex:1 1 auto，会被拉伸或压缩，
  // 直接读 offsetHeight 拿到的是 ComfyUI 分给面板的高度，不是内容高 —— 这正是
  // 「按差值补高」永远补不动的根源。临时把两者摘出 flex、按内容自然高排一次，
  // 量完立刻恢复，得到与节点高度完全无关的目标值。
  const measureExpandedWidgetHeight = () => {
    const section = englishSection;
    const view = englishTokenView;
    const saved = {
      sectionFlex: section.style.flex,
      sectionMinHeight: section.style.minHeight,
      viewFlex: view.style.flex,
      viewMinHeight: view.style.minHeight,
      viewHeight: view.style.height,
      viewMaxHeight: view.style.maxHeight,
    };
    section.style.flex = "none";
    section.style.minHeight = "0";
    view.style.flex = "none";
    view.style.minHeight = "0";
    view.style.height = "auto";
    view.style.maxHeight = "none";
    const styles = getComputedStyle(panel);
    const pixels = (name) => Number.parseFloat(styles.getPropertyValue(name)) || 0;
    // 刻意**不算**插件信息条：跟未开启适应高度时同一套算法（见
    // measureCollapsedWidgetHeight），少算 footer + 一个 row-gap 的量，面板才会
    // 正好溢出这一条的高度 → 右侧出现滚动条、插件信息落在滚动区底部，滚下去才看到。
    // 把 footer 算进来会让节点刚好装下三块：插件信息直接显形、滚动条消失。
    const height = section.offsetHeight
      + (panel.querySelector(".bpi-quick-section")?.offsetHeight ?? 0)
      + pixels("padding-top")
      + pixels("padding-bottom")
      + pixels("border-top-width")
      + pixels("border-bottom-width")
      + pixels("row-gap");
    section.style.flex = saved.sectionFlex;
    section.style.minHeight = saved.sectionMinHeight;
    view.style.flex = saved.viewFlex;
    view.style.minHeight = saved.viewMinHeight;
    view.style.height = saved.viewHeight;
    view.style.maxHeight = saved.viewMaxHeight;
    return Math.ceil(height + 1);
  };
  const requestNodeResize = () => {
    if (state.resizeFrame !== null) cancelAnimationFrame(state.resizeFrame);
    state.resizeFrame = requestAnimationFrame(() => {
      state.resizeFrame = null;
      const width = Math.max(node.size?.[0] ?? 0, 590);
      if (state.fillHeight) {
        if (Math.abs((node.size?.[0] ?? 0) - width) > 0.5) {
          node.setSize?.([width, Number(node.size?.[1]) || COLLAPSED_NODE_MIN_HEIGHT]);
          node.graph?.change?.();
        }
        // 高度统一交给 growNodeForFill 按「内容目标高度」收敛，这里不再按差值重算，
        // 避免两个入口各推一次把节点来回扯。
        growNodeForFill();
        node.graph?.setDirtyCanvas?.(true, true);
        app.graph?.setDirtyCanvas?.(true, true);
        return;
      }
      state.collapsedWidgetHeight = measureCollapsedWidgetHeight();
      panel.style.setProperty("--bpi-collapsed-height", `${state.collapsedWidgetHeight}px`);
      const baseHeight = nodeBaseHeight();
      const targetHeight = inspectorNodeTargetHeight({
        baseHeight,
        targetWidgetHeight: state.collapsedWidgetHeight,
        fallbackBaseHeight: state.nodeBaseHeight ?? 96,
        minimumHeight: COLLAPSED_NODE_MIN_HEIGHT,
      });
      // 高度只补不缩：用户把节点拉大之后，任何一次 render 都不该把它拽回自动高度，
      // 否则「拉大 → 改一个字 → 被打回原形」，拉大等于白拉。宽度仍按最小可用宽度收敛。
      const currentHeight = Number(node.size?.[1]) || 0;
      const nextHeight = Math.max(targetHeight, currentHeight);
      const sizeChanged = Math.abs((node.size?.[0] ?? 0) - width) > 0.5
        || Math.abs(currentHeight - nextHeight) > 0.5;
      if (sizeChanged) {
        node.setSize?.([width, nextHeight]);
        node.graph?.change?.();
      }
      node.graph?.setDirtyCanvas?.(true, true);
      app.graph?.setDirtyCanvas?.(true, true);
    });
  };

  // 适应高度时节点自动往下长，长到英文区完整铺开，只补不缩。
  // 目标高度 =「面板完整铺开所需高度」+「顶部基线」，是**绝对值**，与节点当前高度
  // 无关 —— 这一点是关键。之前按「内容高 − 当前可见高」算差值，在 fill 的 flex
  // 拉伸布局里那个差值恒为 0（英文区被拉伸到正好等于容器高，scrollHeight 也等于
  // clientHeight），于是每次都在 `deficit <= 2` 提前 return，setSize 一次都没执行过。
  // 改成绝对值后不依赖当前布局，点开关那一帧也能算对。
  //
  // **不要再叠「还差多少像素」的兜底项**（scrollHeight − clientHeight 这类）。
  // onResize 每帧都会进来，而那个差值有 1~2px 的恒定取整/间隙误差，会被逐帧累加，
  // 表现就是节点匀速往下长、没有尽头。收敛只能靠绝对值本身：补到 target 就停。
  const growNodeForFill = () => {
    if (!state.fillHeight || !hasNodeSize()) return;
    const view = englishTokenView;
    if (view.classList.contains("bpi-hidden")) return;
    const current = Number(node.size?.[1]) || COLLAPSED_NODE_MIN_HEIGHT;
    const width = Math.max(node.size?.[0] ?? 0, 590);
    // 面板该分到多高，同时喂给 getMaxHeight() 和 CSS 的 --bpi-fill-height：
    // 三处必须同一个值，否则面板会跟着节点一起长，把插件信息从滚动区里顶出来。
    state.fillWidgetHeight = measureExpandedWidgetHeight();
    // 未开启时滚动条靠 .bpi-panel 的 max-height 钉住面板高度；fill 下把它换成
    // 「内容应占的高度」，面板才比内容矮一条 footer、滚动条才出得来。
    panel.style.setProperty("--bpi-fill-height", `${state.fillWidgetHeight}px`);
    fillTarget = Math.min(inspectorNodeTargetHeight({
      baseHeight: nodeBaseHeight(),
      targetWidgetHeight: state.fillWidgetHeight,
      fallbackBaseHeight: 96,
      minimumHeight: COLLAPSED_NODE_MIN_HEIGHT,
    }) + FILL_NODE_EXTRA_HEIGHT, 2400);
    const height = Math.max(current, fillTarget);
    // 2px 滞回：吸收 offsetHeight / padding 取整带来的 ±1px 抖动，避免反复 setSize
    if (height - current <= 2) return;
    node.setSize?.([width, height]);
    node.graph?.change?.();
    node.graph?.setDirtyCanvas?.(true, true);
    app.graph?.setDirtyCanvas?.(true, true);
  };

  const setFillHeight = (next) => {
    const fill = Boolean(next);
    if (fill === state.fillHeight) return;
    state.fillHeight = fill;
    if (!node.properties || typeof node.properties !== "object") node.properties = {};
    node.properties.bpiFillHeight = fill;
    panel.classList.toggle("bpi-fill", fill);
    fillSwitch.checked = fill;
    setTitle(fillSwitchRow, fill
      ? "Back to the automatic height; the prompt area stops following the node"
      : "Let the prompt area grow with the node instead of being capped");
    if (fill) {
      // 先清掉折叠态写死的 360；CSS 首帧可能还没重排完，下一帧再补一次兜底，
      // 也绕过 render 在编辑模式下提前 return 的情况。
      autoFitGreenArea(englishTokenView, 92);
      requestAnimationFrame(() => growNodeForFill());
      requestNodeResize();
    } else {
      // 关掉后 onResize 不再管高度，缓存的目标值一并作废，下次开启重新算
      fillTarget = 0;
      state.fillWidgetHeight = 0;
      panel.style.removeProperty("--bpi-fill-height");
      // 先把英文区收回 360 再量折叠高度：否则量到的是展开后的高度，
      // 面板和节点会被撑大一圈，关掉开关等于没关。
      autoFitGreenArea(englishTokenView, 92);
      state.collapsedWidgetHeight = measureCollapsedWidgetHeight();
      panel.style.setProperty("--bpi-collapsed-height", `${state.collapsedWidgetHeight}px`);
      if (hasNodeSize()) {
        const baseHeight = state.nodeBaseHeight ?? 96;
        node.setSize?.([Math.max(node.size?.[0] ?? 0, 590), Math.max(inspectorNodeTargetHeight({
          baseHeight,
          targetWidgetHeight: state.collapsedWidgetHeight,
          fallbackBaseHeight: state.nodeBaseHeight ?? 96,
          minimumHeight: COLLAPSED_NODE_MIN_HEIGHT,
        }), COLLAPSED_NODE_MIN_HEIGHT)]);
        node.graph?.change?.();
      }
    }
    store.hooks.render();
  };

  // 适应高度下节点不允许缩到内容以下：把节点拖小，下一帧弹回目标高度。
  // 只靠 getMinHeight() 拦不住 —— litegraph 的 distributeSpace 只按现有节点高度
  // 分配空间，节点被拖小时 DOM widget 拿到 min 也只是内容溢出被裁，节点本身照样缩。
  // 推到 rAF 里做，既避开 ComfyUI 的布局回调，也不在 onResize 里同步改 DOM。
  const previousOnResize = node.onResize;
  node.onResize = function () {
    previousOnResize?.apply(this, arguments);
    if (!state.fillHeight || clampFrame !== null || fillTarget <= 0) return;
    // 只处理「被拖小」这一种情况：正常补高时 current 已经等于 fillTarget，这里直接
    // 返回，不再触发任何测量，onResize → setSize → onResize 的闭环就断在这一行。
    if ((Number(node.size?.[1]) || 0) >= fillTarget - 2) return;
    clampFrame = requestAnimationFrame(() => {
      clampFrame = null;
      if (!state.fillHeight || fillTarget <= 0) return;
      if ((Number(node.size?.[1]) || 0) >= fillTarget - 2) return;
      node.setSize?.([Math.max(node.size?.[0] ?? 0, 590), fillTarget]);
      node.graph?.change?.();
      node.graph?.setDirtyCanvas?.(true, true);
      app.graph?.setDirtyCanvas?.(true, true);
    });
  };

  return {
    applyEnglishEditorHeight, autoFitGreenArea, finishManualResize, growNodeForFill,
    hasNodeSize, measureCollapsedWidgetHeight, requestNodeResize,
    resizeCornerHit, resolveDeepestWidget, setFillHeight, startManualResize,
  };
}
