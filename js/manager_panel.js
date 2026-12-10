import { app } from "../../scripts/app.js";
import { normalizeKey, validateTranslationResult } from "./parser.js";
import { mergeImportAsAliases, previewImport, toggleFavorite } from "./dictionary_tools.js";
import { panelSyncHub } from "./panel_sync.js";
import { installBpiWheelGuard } from "./wheel_guard.js";
import { notify, notifyEnabled, setNotifyEnabled } from "./bpi_notify.js";
import { setUndoCombo, undoComboId, undoComboLabel, undoComboOptions } from "./bpi_shortcut.js";
import { setToastEnabled, toastEnabled } from "./bpi_toast.js";
import {
  dragPreviewNodeEnabled,
  dragPreviewTableEnabled,
  setDragPreviewNodeEnabled,
  setDragPreviewTableEnabled,
} from "./bpi_drag_preview.js";
import { deleteAnimNodeEnabled, setDeleteAnimNodeEnabled } from "./bpi_delete_anim.js";
import {
  MANAGER_OPEN_EVENT,
  MANAGER_TAB_ID,
  button,
  buildCategoryPicker,
  deleteCommunityPack,
  deletePersonalTag,
  downloadJson,
  element,
  exportDictionaryPack,
  exportPersonalDictionary,
  field,
  getAssistantConfig,
  helpMark,
  importCommunityPack,
  importTags,
  bulkUpdateTags,
  applyBpiAppearance,
  bpiFetch,
  injectBpiStyles,
  listAssistantModels,
  loadDictionary,
  loadPreferences,
  openTagDialog,
  runCategoryAssistant,
  runInspectorAssistant,
  saveAssistantConfig,
  savePreferences,
  saveTag,
  searchLargeDictionary,
  setLanguageMode,
  setLargeDictionaryEnabled,
  setPackEnabled,
  setPlaceholder,
  setText,
  setTitle,
  t,
  tagCategoryCounts,
  testAssistantConnection,
} from "./bpi_shared.js";
import { createLibraryView, openLibraryItemDialog } from "./bpi_library.js";
import {
  createGreetingAiPanel,
  createGreetingAutoPanel,
  createGreetingOtherPanel,
  createGreetingPersonaPanel,
  generateGreeting,
  greetingEnabled,
  loadGreetingConfig,
  restartGreetingAutoTimer,
  setGreetingRule,
  setSaveTokens,
  setWelcomeEnabled,
  welcomeEnabled,
  setGreetingEnabled,
  startGreeting,
} from "./bpi_greeting.js";

const SECTIONS = [
  ["tag-manager", "Tag Manager"],
  ["tags", "Dictionary"],
  ["packs", "Packs"],
  ["favorites", "Favorites"],
];

// 「跟随选中节点」的开关状态：默认关，关着就是原来只能在下拉里选节点的行为
const FOLLOW_SELECTION_KEY = "bpi.followSelection.v1";
// 系统「减少动态效果」已经处理过一次的标记：只做一次，之后用户手动打开就不再覆盖
const REDUCED_MOTION_KEY = "bpi.reducedMotion.v1";

const manager = {
  data: { tags: [], builtin: [], user: [], packs: [] },
  preferences: loadPreferences(),
  selected: new Set(),
  // 打开侧边栏先看「标签管理」：这是最常用的页，词库退到第二项
  section: "tag-manager",
  loaded: false,
  favoritesLoaded: false,
  tagManagerNodeId: null,
  // 词库页的两个筛选：状态存在这里而不是从 <select> 现读 —— 下拉每次渲染都会
  // replaceChildren，重建那一瞬间 value 是空的，读 DOM 就会把「个人」冲回「全部」
  sourceFilter: "all",
  categoryFilter: "all",
  largeMatches: [],
  largeQuery: "",
  largeLoading: false,
  largeTimer: null,
  largeGeneration: 0,
  syncSource: Symbol("bpi-manager"),
};

let root = null;
let refs = {};

function setStatus(message, kind = "") {
  if (!refs.status) return;
  setText(refs.status, message);
  refs.status.dataset.kind = kind;
}

function isFavorite(english) {
  return manager.preferences.favorites.includes(normalizeKey(english));
}

function changeFavorite(english) {
  manager.preferences = toggleFavorite(manager.preferences, english);
  savePreferences(manager.preferences);
  panelSyncHub.notify("preferences", manager.syncSource);
}

function machineRows() {
  return [...panelSyncHub.machineTranslations.entries()].map(([key, item]) => ({
    key,
    kind: "machine",
    tag: {
      english: item.english ?? key,
      chinese: item.text,
      aliases: [],
      category: "Unconfirmed",
      models: ["general", "anima"],
      source: "bpi-assistant",
      verified: false,
    },
  })).filter((row) => !manager.data.tags.some((tag) => normalizeKey(tag.english) === row.key));
}

function managerRows() {
  const personalKeys = new Set(manager.data.user.map((tag) => normalizeKey(tag.english)));
  const localKeys = new Set(manager.data.tags.map((tag) => normalizeKey(tag.english)));
  return [
    ...manager.data.tags.map((tag) => ({ key: normalizeKey(tag.english), kind: personalKeys.has(normalizeKey(tag.english)) ? "personal" : "builtin", tag })),
    ...manager.largeMatches
      .filter((tag) => !localKeys.has(normalizeKey(tag.english)))
      .map((tag) => ({ key: normalizeKey(tag.english), kind: "large", tag })),
    ...machineRows(),
  ];
}

const refresh = async (notifyPeers = true) => {
  try {
    manager.data = await loadDictionary(true);
    if (notifyPeers) panelSyncHub.notify("dictionary", manager.syncSource);
  } catch (error) {
    setStatus(error.message, "error");
    return;
  }
  renderAll();
};

function rebuildSourceOptions() {
  const current = manager.sourceFilter;
  refs.source.replaceChildren();
  const options = [
    ["all", "All Packs"],
    ["builtin", "Built-in pack enabled"],
    ["personal", "Personal"],
    // 保存时选了「自然语言词库」的条目：和个人词库共用文件，只靠 natural 标记区分，
    // 与分类叫「自然语言」的标签是两回事（后者是 Anima 分类名）。
    ["natural", "Natural Language Dictionary"],
    ...(manager.data.large_dictionary?.available ? [["large", "Danbooru Large Dict"]] : []),
    ["machine", "Pending Machine"],
    ["favorites", "Favorites"],
    ...(manager.data.packs ?? []).map((pack) => [`pack:${pack.id}`, `${pack.enabled ? "✓" : "○"} ${pack.name}`]),
  ];
  for (const [value, label] of options) {
    const option = element("option", "", label);
    option.value = value;
    refs.source.appendChild(option);
  }
  // 选项没了（词包被删/停用）才退回「全部」，否则原样保住用户选的
  manager.sourceFilter = options.some(([value]) => value === current) ? current : "all";
  refs.source.value = manager.sourceFilter;
}

// 自然语言跟普通标签分类不是一个层级，按拼音排会掉到很后面；
// 词库里这个分类名中英两种写法都有（Anima 分类是英文，手填的多是中文），都认。
function isNaturalCategory(name) {
  const value = String(name ?? "").trim().toLowerCase();
  return value === "自然语言" || value === "natural language";
}

function rebuildCategoryOptions() {
  const current = manager.categoryFilter;
  refs.category.replaceChildren();
  const all = element("option", "", "All Categories");
  all.value = "all";
  refs.category.appendChild(all);
  const categories = [...new Set(managerRows().map((row) => row.tag.category).filter(Boolean))].sort((a, b) => a.localeCompare(b, "zh-CN"));
  for (const category of [...categories.filter(isNaturalCategory), ...categories.filter((name) => !isNaturalCategory(name))]) {
    const option = element("option", "", category);
    option.value = category;
    refs.category.appendChild(option);
  }
  manager.categoryFilter = [...refs.category.options].some((option) => option.value === current) ? current : "all";
  refs.category.value = manager.categoryFilter;
}

function deleteMachineTranslation(key) {
  const changed = panelSyncHub.machineTranslations.delete(key);
  if (changed) panelSyncHub.notify("machine", manager.syncSource);
  return changed;
}

async function confirmMachineRows(rows) {
  if (!rows.length) {
    setStatus("Please check unconfirmed machine translations first", "error");
    return;
  }
  try {
    const imported = await importTags(rows.map((row) => ({ ...row.tag, verified: true })), "overwrite");
    for (const row of rows) {
      deleteMachineTranslation(row.key);
      manager.selected.delete(`machine:${row.key}`);
    }
    await refresh();
    setStatus(`Confirmed ${imported.added + imported.replaced} entries; personal dictionary backed up`, "ok");
  } catch (error) {
    setStatus(error.message, "error");
  }
}

async function retranslateMachineRow(row) {
  setStatus(`Translating: “${row.tag.english}”`, "busy");
  try {
    const translated = await runInspectorAssistant("translate", row.tag.english);
    const validation = validateTranslationResult(row.tag.english, translated, {});
    if (!validation.ok) {
      setStatus(`Rejected invalid translation: “${validation.reason}”`, "error");
      return;
    }
    panelSyncHub.machineTranslations.set(row.key, {
      english: row.tag.english,
      text: validation.text,
      source: "bpi-assistant",
      createdAt: Date.now(),
    });
    panelSyncHub.notify("machine", manager.syncSource);
    setStatus(`Re-translated “${row.tag.english}”`, "ok");
  } catch (error) {
    setStatus(error.message, "error");
  }
}

// ---------------------------------------------------------------------------
// 提示词优化：给勾选的个人词条逐条问 AI，确认一条存一条
// ---------------------------------------------------------------------------

// 「未分类」的判定：空值、插件自己的 Uncategorized、中文「未分类」，还有后端把
// 空分类落库时写的「自定义」——它没有独立语义，同样是没分类的产物。
const isUncategorizedTag = (category) => {
  const value = String(category ?? "").trim();
  return !value || value === "Uncategorized" || value === "未分类" || value === "自定义";
};

const waitFor = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 逐条确认弹窗。items 里只放个人词库条目：内置/词包/大词库是只读的，
// 要改它们的分类只能覆盖成个人词条，那是用户自己的决定，不在这里偷偷做。
function openCategoryOptimizeDialog(items, { whitelist = [], prefetch = 0 } = {}) {
  // 白名单开着时候选就是白名单本身；关着就照旧从词库现有分类里挑
  const candidates = whitelist.length ? whitelist : tagCategoryCounts(manager.data).map((entry) => entry.name);
  const shade = element("div", "bpi-modal-shade");
  const modal = element("div", "bpi-modal");
  const title = element("h3", "");
  const form = element("div", "bpi-form");

  // 英文只读：这一页只调分类和中文名，改英文该去「编辑」弹窗
  const englishText = element("span", "bpi-field-static");
  form.append(element("label", "", "英文"), englishText);

  const chineseLabel = element("label", "", "中文名");
  const chineseInput = element("input");
  chineseInput.id = "bpi-field-category-chinese";
  chineseInput.autocomplete = "off";
  chineseLabel.htmlFor = chineseInput.id;
  form.append(chineseLabel, chineseInput);

  const categoryLabel = element("label", "", "分类");
  const picker = buildCategoryPicker({ categories: candidates });
  form.append(categoryLabel, picker.root);

  // 状态行：AI 在跑 / 返回异常 / 建议了什么，都写在这一行，不另开提示
  const note = element("div", "bpi-config-note");
  note.style.gridColumn = "1 / -1";
  form.appendChild(note);

  const actions = element("div", "bpi-modal-actions");
  const cancelButton = button("取消", () => close());
  const skipButton = button("跳过", () => skipCurrent());
  const saveButton = button("保存", () => saveCurrent(), "bpi-primary");
  const saveAllButton = button("全部保存", () => armSaveAll());

  const results = new Map();
  const failures = new Map();
  // 同一条不重复发：预取和当前条可能同时想要同一条，共用一次请求
  const inflight = new Map();
  // 所有请求排一条队：后端并发只有 2 个槽，前端也不该一次打好几个
  let queue = Promise.resolve();
  let index = 0;
  // 等的是哪一条，而不是「有没有在等」：跳过之后上一条的结果回来，
  // 不能把屏幕上这一条的「分析中」状态顺手清掉
  let pendingKey = null;
  let cancelled = false;
  let saved = 0;
  let skipped = 0;
  let failed = 0;
  // 全部保存时一条一条记下来，跑完用它填结果窗口
  const outcomes = [];
  let armed = false;
  let armTimer = 0;
  let onKey = null;

  const currentItem = () => items[index];

  const setNote = (message, { warn = false, retry = false } = {}) => {
    note.replaceChildren();
    note.classList.toggle("bpi-config-note-warn", warn);
    note.appendChild(element("span", "", message));
    if (retry) {
      const retryButton = button("重试", () => retryCurrent(), "bpi-mini");
      retryButton.style.marginLeft = "8px";
      note.appendChild(retryButton);
    }
  };

  const syncButtons = () => {
    saveButton.disabled = !picker.value() || !chineseInput.value.trim();
  };

  // 建议只在用户还没动手时填：正在改中文名的人，不该被迟到的 AI 结果覆盖
  const applySuggestion = (item, suggestion) => {
    const typed = chineseInput.value.trim();
    const original = String(item.tag.chinese ?? "").trim();
    if (!typed || typed === original) chineseInput.value = suggestion.chinese || original;
    if (!picker.value()) picker.setValue(suggestion.category);
  };

  const renderCurrent = () => {
    const item = currentItem();
    if (!item) return;
    const suggestion = results.get(item.key);
    const failure = failures.get(item.key);
    if (suggestion) applySuggestion(item, suggestion);
    if (pendingKey === item.key) {
      setNote("AI 正在分析…");
    } else if (failure) {
      setNote(`AI 返回异常：${failure}`, { warn: true, retry: true });
    } else if (suggestion) {
      const chineseHint = suggestion.chinese ? `中文名「${suggestion.chinese}」` : "中文名沿用原来的";
      if (suggestion.whitelisted === false) {
        // 白名单开着但模型没听话：不拦，把选择权交回给用户
        setNote(`「${suggestion.category}」不在白名单里，用不用你定｜${chineseHint}`, { warn: true });
      } else if (suggestion.rawCategory && suggestion.rawCategory !== suggestion.category) {
        setNote(`AI 给「${suggestion.rawCategory}」，已归到白名单的「${suggestion.category}」｜${chineseHint}`);
      } else {
        const isNew = !candidates.includes(suggestion.category);
        setNote(`AI 建议：分类「${suggestion.category}」${isNew ? "（词库里还没有这个分类）" : ""}｜${chineseHint}`);
      }
    } else {
      setNote("可以自己填分类后保存，或点「跳过」");
    }
    syncButtons();
  };

  // 切到下一条：先把两个输入框重置成这条原始值，再让 renderCurrent 决定要不要等 AI
  const selectCurrent = () => {
    const item = currentItem();
    if (!item) return;
    setText(title, `提示词优化 ${index + 1} / ${items.length}`);
    setText(englishText, item.tag.english);
    chineseInput.value = item.tag.chinese ?? "";
    picker.setValue("");
    renderCurrent();
  };

  // 预取窗口：当前条之后 n 条。窗口滑走后，排队里的旧任务直接作废
  const prefetchCount = Math.max(0, Math.min(10, Math.round(Number(prefetch) || 0)));
  const isPrefetchStale = (item) => {
    const at = items.indexOf(item);
    return at <= index || at > index + prefetchCount;
  };

  const runRequest = async (item, background) => {
    if (cancelled) return null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        const suggestion = await runCategoryAssistant(item.tag.english, item.tag.chinese ?? "", candidates);
        results.set(item.key, suggestion);
        failures.delete(item.key);
        return suggestion;
      } catch (error) {
        // 撞到插件自己的「30 次 / 60 秒」就等窗口滑过去再试，别直接算失败
        if (error.status === 429 && attempt < 3 && !cancelled) {
          // 后台预取撞限流就直接放掉：不占着排队，用户真翻到时会重新问
          if (background) return null;
          if (currentItem()?.key === item.key) setNote("请求太频繁，等待自动重试…");
          await waitFor(15000);
          if (cancelled) return null;
          continue;
        }
        failures.set(item.key, error.message);
        return null;
      }
    }
    return null;
  };

  const requestFor = (item, background = false) => {
    const cached = results.get(item.key);
    if (cached) return Promise.resolve(cached);
    const running = inflight.get(item.key);
    if (running) return running;
    const task = queue.then(() => {
      // 后台预取：窗口已经滑走了就别再问，更别把用户正要看的那条堵在队列后面
      if (background && (cancelled || isPrefetchStale(item))) return null;
      return runRequest(item, background);
    });
    // 队尾吞掉异常：一条失败不该把后面整队卡住
    queue = task.then(() => {}, () => {});
    const done = () => inflight.delete(item.key);
    task.then(done, done);
    inflight.set(item.key, task);
    return task;
  };

  // 预取：把当前条之后 n 条提前问好。一条一条排队，不跟前一条抢并发
  const prefetchNext = async () => {
    if (cancelled || !prefetchCount) return;
    const item = items.find((entry, at) => at > index && at <= index + prefetchCount
      && !results.has(entry.key) && !failures.has(entry.key) && !inflight.has(entry.key));
    if (!item) return;
    await requestFor(item, true);
    if (!cancelled) prefetchNext();
  };

  const loadCurrent = async () => {
    const item = currentItem();
    if (!item || results.has(item.key) || failures.has(item.key)) {
      renderCurrent();
      prefetchNext();
      return;
    }
    pendingKey = item.key;
    renderCurrent();
    await requestFor(item);
    if (pendingKey === item.key) pendingKey = null;
    if (!cancelled && currentItem()?.key === item.key) renderCurrent();
    // 当前条问完再往下铺，免得和它在同一时刻挤两个请求
    prefetchNext();
  };

  const retryCurrent = async () => {
    const item = currentItem();
    if (!item || pendingKey === item.key) return;
    failures.delete(item.key);
    results.delete(item.key);
    await loadCurrent();
  };

  const advance = () => {
    if (index >= items.length - 1) {
      finish();
      return;
    }
    index += 1;
    selectCurrent();
    loadCurrent();
  };

  const saveCurrent = async () => {
    const item = currentItem();
    if (!item) return;
    const category = String(picker.value() || "").trim();
    const chinese = String(chineseInput.value || "").trim();
    if (!category) {
      setStatus("先填一个分类再保存", "error");
      return;
    }
    if (!chinese) {
      setStatus("中文名不能为空", "error");
      return;
    }
    saveButton.disabled = true;
    try {
      await saveTag({ ...item.tag, category, chinese });
      item.tag = { ...item.tag, category, chinese };
      saved += 1;
      advance();
    } catch (error) {
      setStatus(error.message, "error");
      syncButtons();
    }
  };

  const skipCurrent = () => {
    if (currentItem()) skipped += 1;
    advance();
  };

  const disarmSaveAll = () => {
    armed = false;
    clearTimeout(armTimer);
    setText(saveAllButton, "全部保存");
    saveAllButton.classList.remove("bpi-danger");
  };

  // 「全部保存」要按两次：第一次只是把按钮变成确认态，3 秒没点就自己收回
  const armSaveAll = () => {
    if (armed) {
      saveAllRemaining();
      return;
    }
    armed = true;
    setText(saveAllButton, `再点一次（剩余 ${items.length - index} 条）`);
    saveAllButton.classList.add("bpi-danger");
    armTimer = setTimeout(disarmSaveAll, 3000);
  };

  const saveAllRemaining = async () => {
    disarmSaveAll();
    saveAllButton.disabled = true;
    for (let cursor = index; cursor < items.length; cursor += 1) {
      if (cancelled) return;
      const item = items[cursor];
      let category;
      let chinese;
      // 当前这条用屏幕上显示的值：用户可能已经改过 AI 的建议
      if (cursor === index) {
        category = String(picker.value() || "").trim();
        chinese = String(chineseInput.value || "").trim();
      } else {
        const suggestion = results.get(item.key) ?? await requestFor(item);
        if (cancelled) return;
        category = String(suggestion?.category ?? "").trim();
        chinese = String(suggestion?.chinese ?? "").trim() || String(item.tag.chinese ?? "").trim();
      }
      if (!category || !chinese) {
        skipped += 1;
        continue;
      }
      try {
        await saveTag({ ...item.tag, category, chinese });
        item.tag = { ...item.tag, category, chinese };
        saved += 1;
        // 白名单开着、AI 给的分类不在清单里：存是存了，但要让人事后能看见
        const suggestion = results.get(item.key);
        outcomes.push({
          english: item.tag.english,
          category,
          chinese,
          status: suggestion?.whitelisted === false ? "warning" : "saved",
        });
      } catch (error) {
        failed += 1;
        outcomes.push({
          english: item.tag.english,
          category,
          chinese,
          status: "failed",
          reason: error.message,
        });
      }
      setText(saveAllButton, `保存中 ${saved} / ${items.length}`);
    }
    finishWithSummary();
  };

  const close = () => {
    if (cancelled) return;
    cancelled = true;
    clearTimeout(armTimer);
    if (onKey) document.removeEventListener("keydown", onKey, true);
    picker.destroy();
    shade.remove();
    // 存过才刷新：单纯取消不动列表，勾选状态也保持原样
    if (saved > 0) refresh();
  };

  const finish = () => {
    close();
    const parts = [`已保存 ${saved} 条`];
    if (skipped) parts.push(`跳过 ${skipped} 条`);
    setStatus(parts.join("，"), "ok");
  };

  // 全部保存跑完：状态栏报一句，同时把每条的结果摊开在结果窗口里
  const finishWithSummary = () => {
    close();
    const parts = [`已保存 ${saved} 条`];
    if (skipped) parts.push(`跳过 ${skipped} 条`);
    if (failed) parts.push(`失败 ${failed} 条`);
    setStatus(parts.join("，"), failed ? "error" : "ok");
    openCategorySummaryWindow(outcomes, { saved, skipped, failed });
  };

  onKey = (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      close();
    }
  };

  chineseInput.addEventListener("input", syncButtons);
  picker.root.addEventListener("input", syncButtons, true);
  actions.append(cancelButton, skipButton, saveButton, saveAllButton);
  modal.append(title, form, actions);
  shade.appendChild(modal);
  document.body.appendChild(shade);
  document.addEventListener("keydown", onKey, true);
  shade.addEventListener("mousedown", (event) => {
    if (event.target === shade) close();
  });
  modal.addEventListener("mousedown", (event) => event.stopPropagation());
  selectCurrent();
  loadCurrent();
}

// 「全部保存」跑完之后的结果窗口：一条一行，谁成功了、最后写进去的分类和中文名是什么。
// 失败的行把原因写在中文名那一列，省得再猜「为什么这条没成功」。
const SUMMARY_STATES = {
  saved: ["bpi-summary-state-ok", "已保存", "M2 7.4 L5.2 10.6 L12 3.8"],
  warning: ["bpi-summary-state-warn", "已保存 · 不在白名单", "M7 3.2 L7 8 M7 10.6 L7 11"],
  failed: ["bpi-summary-state-fail", "失败", "M3.4 3.4 L10.6 10.6 M10.6 3.4 L3.4 10.6"],
};

function summaryStateCell(row) {
  const [className, label, pathData] = SUMMARY_STATES[row.status] ?? SUMMARY_STATES.saved;
  const cell = element("td");
  const wrap = element("span", `bpi-summary-state ${className}`);
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 14 14");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  const circle = document.createElementNS(ns, "circle");
  circle.setAttribute("cx", "7");
  circle.setAttribute("cy", "7");
  circle.setAttribute("r", "6");
  circle.setAttribute("fill", "none");
  circle.setAttribute("stroke", "currentColor");
  circle.setAttribute("stroke-width", "1.2");
  const mark = document.createElementNS(ns, "path");
  mark.setAttribute("d", pathData);
  mark.setAttribute("fill", "none");
  mark.setAttribute("stroke", "currentColor");
  mark.setAttribute("stroke-width", "1.3");
  mark.setAttribute("stroke-linecap", "round");
  mark.setAttribute("stroke-linejoin", "round");
  svg.append(circle, mark);
  wrap.append(svg, element("span", "", label));
  cell.appendChild(wrap);
  return cell;
}

function openCategorySummaryWindow(rows, stats) {
  const shade = element("div", "bpi-modal-shade");
  const modal = element("div", "bpi-modal bpi-summary-modal");
  const head = element("div", "bpi-summary-head");
  const counts = [`成功 ${stats.saved}`];
  if (stats.skipped) counts.push(`跳过 ${stats.skipped}`);
  if (stats.failed) counts.push(`失败 ${stats.failed}`);
  head.append(
    element("span", "bpi-summary-title", "提示词优化完成"),
    element("span", "bpi-summary-stats", counts.join(" · ")),
  );

  const body = element("div", "bpi-summary-body");
  if (rows.length) {
    const table = element("table", "bpi-summary-table");
    const thead = element("thead");
    const headRow = element("tr");
    for (const label of ["状态", "英文标签", "分类", "中文名"]) headRow.appendChild(element("th", "", label));
    thead.appendChild(headRow);
    table.appendChild(thead);
    // 数据放进 tbody：斑马纹按 tbody 里的行数算，不会把表头算进去
    const tbody = element("tbody");
    for (const row of rows) {
      const tr = element("tr");
      tr.appendChild(summaryStateCell(row));
      tr.appendChild(element("td", "bpi-summary-en", row.english));
      const categoryCell = element("td");
      if (row.category) categoryCell.appendChild(element("span", "bpi-summary-chip", row.category));
      else categoryCell.textContent = "—";
      tr.appendChild(categoryCell);
      const chineseCell = element("td");
      if (row.status === "failed") {
        chineseCell.textContent = row.reason || "请求失败";
        chineseCell.classList.add("bpi-summary-state-fail");
      } else {
        chineseCell.textContent = row.chinese || "—";
      }
      tr.appendChild(chineseCell);
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    body.appendChild(table);
  } else {
    body.appendChild(element("div", "bpi-config-note", "这一批没有成功保存的条目"));
  }

  const foot = element("div", "bpi-summary-foot");
  foot.append(element("span", "bpi-summary-note", "关闭后词库列表会自动刷新"));
  const close = () => shade.remove();
  foot.appendChild(button("关闭", close, "bpi-primary"));
  modal.append(head, body, foot);
  shade.appendChild(modal);
  document.body.appendChild(shade);
  shade.addEventListener("mousedown", (event) => {
    if (event.target === shade) close();
  });
  modal.addEventListener("mousedown", (event) => event.stopPropagation());
}

// 词库页底部按钮：把勾选的个人词条交给 AI 补分类。只读条目选中了也跳过，
// 单笔提示一句，别让用户以为点了没反应。
const startCategoryOptimize = async () => {
  const selected = managerRows().filter((row) => manager.selected.has(`${row.kind}:${row.key}`));
  const personal = selected.filter((row) => row.kind === "personal");
  if (!personal.length) {
    setStatus("先在列表里勾选要优化的个人词库条目", "error");
    return;
  }
  // 白名单是全局配置：每次点都重新读一遍，设置里改完保存就立刻生效
  let whitelist = [];
  let whitelistEnabled = false;
  let prefetch = 0;
  try {
    const settings = await getAssistantConfig();
    whitelistEnabled = Boolean(settings.category_whitelist_enabled);
    if (whitelistEnabled) {
      whitelist = (settings.category_whitelist ?? [])
        .map((name) => String(name ?? "").trim())
        .filter(Boolean);
    }
    // 预取默认开 3 条；关掉就是一条一条等
    if (settings.category_prefetch_enabled !== false) {
      prefetch = Math.max(1, Math.min(10, Number(settings.category_prefetch_count) || 3));
    }
  } catch {
    // 配置读不到就当都没开，退回最原始的行为
  }
  if (whitelistEnabled && !whitelist.length) {
    setStatus("白名单是空的：先在设置里填几个分类，或把开关关掉", "error");
    return;
  }
  const readonlyCount = selected.length - personal.length;
  if (readonlyCount) setStatus(`已跳过 ${readonlyCount} 条非个人词库条目`, "ok");
  openCategoryOptimizeDialog(personal.map((row) => ({ key: row.key, tag: { ...row.tag } })), { whitelist, prefetch });
};

function renderRows() {
  if (!refs.rows) return;
  rebuildSourceOptions();
  rebuildCategoryOptions();
  const query = refs.search.value.trim().toLowerCase();
  const category = manager.categoryFilter;
  const source = manager.sourceFilter;
  const rows = managerRows().filter((row) => {
    if (source === "natural" && !row.tag.natural) return false;
    if (source === "favorites" && !isFavorite(row.tag.english)) return false;
    if (source.startsWith("pack:") && row.tag.pack_id !== source.slice(5)) return false;
    if (!["all", "favorites", "natural"].includes(source) && !source.startsWith("pack:") && row.kind !== source) return false;
    if (category !== "all" && row.tag.category !== category) return false;
    if (query) {
      const haystack = [row.tag.english, row.tag.chinese, row.tag.category, ...(row.tag.aliases ?? [])].join("\n").toLowerCase();
      if (!haystack.includes(query)) return false;
    }
    return true;
  });
  refs.rows.replaceChildren();
  const selectAll = element("input");
  selectAll.type = "checkbox";
  selectAll.checked = rows.length > 0 && rows.every((row) => manager.selected.has(`${row.kind}:${row.key}`));
  selectAll.addEventListener("change", () => {
    for (const row of rows) {
      const id = `${row.kind}:${row.key}`;
      if (selectAll.checked) manager.selected.add(id); else manager.selected.delete(id);
    }
    renderRows();
  });
  // 「未分类」只数个人词库：内置/词包/大词库是只读的，给它们补分类得覆盖成
  // 个人词条，那是另一件事，不该混在这个一键勾选里
  const uncategorized = rows.filter((row) => row.kind === "personal" && isUncategorizedTag(row.tag.category));
  const uncategorizedIds = uncategorized.map((row) => `personal:${row.key}`);
  const uncategorizedToggle = element("input");
  uncategorizedToggle.type = "checkbox";
  uncategorizedToggle.style.cssText = "margin:0;accent-color:#3f83ba";
  uncategorizedToggle.checked = uncategorizedIds.length > 0
    && uncategorizedIds.every((id) => manager.selected.has(id));
  uncategorizedToggle.disabled = uncategorizedIds.length === 0;
  uncategorizedToggle.addEventListener("change", () => {
    for (const id of uncategorizedIds) {
      if (uncategorizedToggle.checked) manager.selected.add(id);
      else manager.selected.delete(id);
    }
    renderRows();
  });
  // 跟「全选」一样是开关，不是按钮：文字包在 label 里，点字也能勾
  const uncategorizedLabel = element("label");
  uncategorizedLabel.style.cssText = "display:inline-flex;align-items:center;gap:5px;cursor:pointer;user-select:none";
  setTitle(uncategorizedLabel, "勾上就把当前列表里所有未分类的个人词条全选上");
  uncategorizedLabel.append(uncategorizedToggle, element("span", "", `未分类 ${uncategorized.length}`));
  const header = element("div", "bpm-row");
  const headerTop = element("div", "bpm-row-top");
  const selectAllText = element("span", "bpm-row-en", `Select all (${rows.length} items)`);
  // 表头这一行两个开关要挨着：不让带 flex:1 的文字把后面的开关推到最右边
  selectAllText.style.flex = "none";
  headerTop.append(selectAll, selectAllText, uncategorizedLabel);
  header.appendChild(headerTop);
  refs.rows.appendChild(header);
  for (const row of rows) {
    const { tag, key, kind } = row;
    const id = `${kind}:${key}`;
    const item = element("div", "bpm-row");
    const top = element("div", "bpm-row-top");
    const checkbox = element("input");
    checkbox.type = "checkbox";
    checkbox.checked = manager.selected.has(id);
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) manager.selected.add(id); else manager.selected.delete(id);
      renderRows();
    });
    const english = element("span", "bpm-row-en", tag.english);
    setTitle(english, tag.aliases?.length ? `Aliases: ${tag.aliases.join(", ")}` : tag.english);
    top.append(checkbox, english);
    if (tag.category) top.appendChild(element("span", "bpi-badge", tag.category));
    item.appendChild(top);
    item.appendChild(element("div", "bpm-row-zh", tag.chinese));
    const meta = element("div", "bpm-row-meta");
    const sourceName = kind === "machine" ? "Machine" : kind === "personal" ? "Personal" : kind === "large" ? "Danbooru Large Dict" : (tag.pack_name ?? "Built-in");
    meta.appendChild(element("span", "", sourceName));
    const star = button(isFavorite(tag.english) ? "★ Unfavorite" : "☆ Favorite", () => {
      changeFavorite(tag.english);
      renderRows();
    }, `bpi-mini${isFavorite(tag.english) ? " bpi-star bpi-starred" : ""}`);
    meta.appendChild(star);
    item.appendChild(meta);
    const actions = element("div", "bpm-actions");
    actions.appendChild(button("Copy", async () => {
      try {
        await navigator.clipboard.writeText(tag.english);
        setStatus(`Copied “${tag.english}”`, "ok");
      } catch {
        setStatus("Browser denied clipboard write", "error");
      }
    }, "bpi-mini"));
    if (kind === "machine") {
      actions.append(
        button("Confirm", () => confirmMachineRows([row]), "bpi-mini bpi-primary"),
        button("Re-translate", () => retranslateMachineRow(row), "bpi-mini"),
        button("Delete pending", () => {
          deleteMachineTranslation(key);
          manager.selected.delete(id);
          renderRows();
        }, "bpi-mini"),
      );
    } else {
      actions.appendChild(button(kind === "large" ? "Save Personal" : "Edit", () => openTagDialog(tag, refresh), "bpi-mini"));
      if (kind === "personal") {
        const hasBuiltin = manager.data.builtin.some((item2) => normalizeKey(item2.english) === normalizeKey(tag.english));
        actions.appendChild(button(hasBuiltin ? "Reset Built-in" : "Delete", async () => {
          if (!window.confirm(`${hasBuiltin ? "Delete override & restore built-in" : "Delete Personal Tag"}“${tag.english}”?`)) return;
          try {
            await deletePersonalTag(tag.english);
            manager.selected.delete(id);
            await refresh();
            setStatus(`Processed “${tag.english}”`, "ok");
          } catch (error) { setStatus(error.message, "error"); }
        }, "bpi-mini bpi-danger"));
      }
    }
    item.appendChild(actions);
    refs.rows.appendChild(item);
  }
  if (manager.largeLoading) refs.rows.appendChild(element("div", "bpm-loading", "Querying Danbooru large dictionary..."));
  if (!rows.length && !manager.largeLoading) {
    const emptyText = source === "large" && !query
      ? "Large dictionary loads on demand; enter English or Chinese keywords above."
      : "No entries match the current filter.";
    refs.rows.appendChild(element("div", "bpm-loading", emptyText));
  }
  const large = manager.data.large_dictionary;
  // 分段翻译再拼：大词库有「未安装 / 按需 / 已停用」三种形态，整句做键会漏掉其中几种
  const largeSummary = large?.available
    ? t(`Large ${large.count} (${large.enabled ? "on-demand" : "disabled"})`)
    : t("Large not installed");
  const enabledPacks = (manager.data.packs ?? []).filter((pack) => pack.enabled).length;
  setText(refs.summary, [
    t(`Showing ${rows.length}`),
    t(`Selected ${manager.selected.size}`),
    t(`Enabled packs ${enabledPacks}/${manager.data.packs?.length ?? 0}`),
    t(`Built-in ${manager.data.builtin.length}`),
    largeSummary,
    t(`Personal ${manager.data.user.length}`),
    t(`Pending ${machineRows().length}`),
  ].join(" | "));
}

function renderPacks() {
  if (!refs.packList) return;
  refs.packList.replaceChildren();
  const personalCard = element("div", "bpi-pack-card bpi-pack-personal");
  const personalMarker = element("span", "bpi-badge bpi-confidence-high", "Highest");
  const personalBody = element("div");
  personalBody.append(element("div", "bpi-pack-name", "Personal"), element("div", "bpi-pack-meta", `${manager.data.user.length} items | Local user | Always enabled, overrides same-name entries`));
  personalCard.append(personalMarker, personalBody, element("div", "bpi-pack-controls", "Cannot disable"));
  refs.packList.appendChild(personalCard);
  const large = manager.data.large_dictionary;
  if (large) {
    const card = element("div", `bpi-pack-card${large.enabled && large.available ? "" : " bpi-pack-disabled"}`);
    const toggle = element("input", "bpi-switch");
    toggle.type = "checkbox";
    toggle.checked = Boolean(large.enabled);
    toggle.disabled = !large.available;
    setTitle(toggle, large.available ? "Enable or disable large dictionary on-demand lookup" : "Large dictionary database not installed");
    toggle.addEventListener("change", async () => {
      toggle.disabled = true;
      try {
        await setLargeDictionaryEnabled(toggle.checked);
        await refresh();
        manager.largeMatches = [];
        manager.largeQuery = "";
        setStatus(`${toggle.checked ? "Enabled" : "Disabled"} Danbooru Large Dict`, "ok");
      } catch (error) {
        setStatus(error.message, "error");
        toggle.checked = !toggle.checked;
        toggle.disabled = false;
      }
    });
    const body = element("div");
    body.append(
      element("div", "bpi-pack-name", large.name),
      element("div", "bpi-pack-meta", large.available
        ? `${large.count} items | v“${large.version}” | “${large.source}” | read-only, on-demand`
        : "Database not installed | small dictionaries unaffected"),
    );
    const controls = element("div", "bpi-pack-controls", large.available ? "Read-only" : "Unavailable");
    card.append(toggle, body, controls);
    refs.packList.appendChild(card);
  }
  for (const pack of manager.data.packs ?? []) {
    const card = element("div", `bpi-pack-card${pack.enabled ? "" : " bpi-pack-disabled"}`);
    const toggle = element("input", "bpi-switch");
    toggle.type = "checkbox";
    toggle.checked = Boolean(pack.enabled);
    setTitle(toggle, pack.enabled ? "Click to disable this pack" : "Click to enable this pack");
    toggle.addEventListener("change", async () => {
      toggle.disabled = true;
      try {
        await setPackEnabled(pack.id, toggle.checked);
        await refresh();
        manager.selected.clear();
        setStatus(`${toggle.checked ? "Enabled" : "Disabled"} “${pack.name}”`, "ok");
      } catch (error) {
        setStatus(error.message, "error");
        toggle.checked = !toggle.checked;
        toggle.disabled = false;
      }
    });
    const body = element("div");
    body.append(
      element("div", "bpi-pack-name", pack.name),
      element("div", "bpi-pack-meta", `${pack.count} items | v“${pack.version}” | “${pack.source}”${pack.license ? ` | License “${pack.license}”` : ""}`),
    );
    const controls = element("div", "bpi-pack-controls");
    controls.appendChild(button("Export", async () => {
      try {
        const payload = await exportDictionaryPack(pack.id);
        downloadJson(payload, `bpi-pack-${pack.id}-${new Date().toISOString().slice(0, 10)}.json`);
        setStatus(`Exported “${pack.name}”`, "ok");
      } catch (error) { setStatus(error.message, "error"); }
    }, "bpi-mini"));
    if (!pack.readonly) {
      controls.appendChild(button("Delete", async () => {
        if (!window.confirm(`Delete community pack “${pack.name}”? File is backed up first; recoverable from data/backups.`)) return;
        try {
          await deleteCommunityPack(pack.id);
          await refresh();
          manager.selected.clear();
          setStatus(`Deleted and backed up “${pack.name}”`, "ok");
        } catch (error) { setStatus(error.message, "error"); }
      }, "bpi-mini bpi-danger"));
    }
    card.append(toggle, body, controls);
    refs.packList.appendChild(card);
  }
}

function openCommunityPackPreview(payload, filename) {
  if (!payload || !Array.isArray(payload.tags)) {
    setStatus("Community dictionary file must contain a tags array", "error");
    return;
  }
  const shade = element("div", "bpi-modal-shade");
  const modal = element("div", "bpi-modal");
  modal.appendChild(element("h3", "", "Import as community pack"));
  const form = element("div", "bpi-community-form");
  const metadata = payload.pack && typeof payload.pack === "object" ? payload.pack : {};
  const fallbackName = String(filename ?? "community-pack.json").replace(/\.json$/i, "");
  const fields = {};
  for (const [key, label, value, placeholder] of [
    ["name", "Pack Name", metadata.name ?? fallbackName, "e.g.: community pose extension"],
    ["id", "Pack ID (optional)", metadata.id ?? "", "English, numbers, hyphens"],
    ["version", "Version", metadata.version ?? "1.0.0", "e.g.: 1.0.0"],
    ["source", "Source", metadata.source ?? "Community Import", "Community or author name"],
    ["license", "License (optional)", metadata.license ?? "", "e.g.: CC BY 4.0"],
    ["homepage", "Homepage (optional)", metadata.homepage ?? "", "Records source only; no automatic access"],
  ]) {
    form.appendChild(element("label", "", label));
    const input = element("input");
    input.value = value;
    setPlaceholder(input, placeholder);
    fields[key] = input;
    form.appendChild(input);
  }
  modal.appendChild(form);
  const preview = element("div", "bpi-community-preview");
  const sampleText = payload.tags.slice(0, 8).map((tag) => `${tag?.english ?? "?"} → ${tag?.chinese ?? "?"}`).join("; ");
  setText(preview, `${t(`Tags ${payload.tags.length}`)} | ${t("Sample")}: ${sampleText}`);
  modal.appendChild(preview);
  const overwriteLine = element("label", "bpm-toolbar");
  const overwrite = element("input");
  overwrite.type = "checkbox";
  overwriteLine.append(overwrite, element("span", "", "Overwrite if same pack ID exists (auto-backup before update)"));
  modal.appendChild(overwriteLine);
  const error = element("div", "bpi-status");
  error.dataset.kind = "error";
  modal.appendChild(error);
  const actions = element("div", "bpi-modal-actions");
  const close = () => shade.remove();
  const confirm = button("Import Community Pack", async () => {
    if (!fields.name.value.trim()) { setText(error, "Pack name cannot be empty"); return; }
    confirm.disabled = true;
    try {
      const result = await importCommunityPack({
        ...payload,
        pack: {
          ...metadata,
          name: fields.name.value.trim(),
          id: fields.id.value.trim(),
          version: fields.version.value.trim(),
          source: fields.source.value.trim(),
          license: fields.license.value.trim(),
          homepage: fields.homepage.value.trim(),
        },
      }, overwrite.checked);
      close();
      await refresh();
      setStatus(`${result.replaced ? t("Updated") : t("Imported")} ${t(`community pack “${result.name}”, ${result.count} items`)}`, "ok");
    } catch (importError) {
      setText(error, importError.message);
      confirm.disabled = false;
    }
  }, "bpi-primary");
  actions.append(button("Cancel", close), confirm);
  modal.appendChild(actions);
  shade.appendChild(modal);
  document.body.appendChild(shade);
  shade.addEventListener("mousedown", (event) => { if (event.target === shade) close(); });
  modal.addEventListener("mousedown", (event) => event.stopPropagation());
  setTimeout(() => fields.name.focus(), 0);
}

function openImportPreview(payload) {
  if (!payload || !Array.isArray(payload.tags)) {
    setStatus("No tags array in file", "error");
    return;
  }
  const report = previewImport(payload.tags, manager.data.tags);
  const shade = element("div", "bpi-modal-shade");
  const modal = element("div", "bpi-modal");
  modal.appendChild(element("h3", "", "Import Personal Dictionary Preview"));
  const stats = element("div", "bpi-import-stat");
  stats.append(
    element("span", "", `Total ${report.total}`),
    element("span", "", `Added ${report.added}`),
    element("span", "", `Conflicts ${report.conflicts.length}`),
    element("span", "", `Duplicates ${report.duplicates}`),
    element("span", report.invalid ? "bpi-danger-text" : "", `Invalid ${report.invalid}`),
  );
  modal.appendChild(stats);
  const explanation = element("p", "", "Current personal dictionary is backed up before import. You can keep current explanations, use imported ones, or merge different Chinese texts as aliases. Built-in files are never modified.");
  modal.appendChild(explanation);
  if (report.conflicts.length) {
    const conflicts = element("div", "bpi-import-conflicts");
    const header = element("div", "bpi-import-conflict");
    header.append(element("strong", "", "English"), element("strong", "", "Current explanation"), element("strong", "", "Imported explanation"));
    conflicts.appendChild(header);
    for (const conflict of report.conflicts.slice(0, 100)) {
      const row = element("div", "bpi-import-conflict");
      row.append(element("span", "", conflict.english), element("span", "", conflict.current), element("span", "", conflict.incoming));
      conflicts.appendChild(row);
    }
    modal.appendChild(conflicts);
  }
  const modeLine = element("div", "bpm-toolbar");
  const modeLabel = element("label", "", "Conflict:");
  const mode = element("select", "bpi-mode");
  for (const [value, label] of [["skip", "Keep current explanations"], ["overwrite", "Use imported explanations"], ["alias", "Import as Chinese aliases"]]) {
    const option = element("option", "", label);
    option.value = value;
    mode.appendChild(option);
  }
  modeLine.append(modeLabel, mode);
  modal.appendChild(modeLine);
  const error = element("div", "bpi-status");
  error.dataset.kind = "error";
  modal.appendChild(error);
  const actions = element("div", "bpi-modal-actions");
  const close = () => shade.remove();
  const confirm = button("Confirm Import", async () => {
    if (report.invalid) return;
    confirm.disabled = true;
    try {
      let importValues = payload.tags;
      let importMode = mode.value;
      if (mode.value === "alias") {
        importValues = mergeImportAsAliases(payload.tags, manager.data.tags);
        importMode = "overwrite";
      }
      const imported = await importTags(importValues, importMode);
      close();
      await refresh();
      setStatus(`Import complete: added ${imported.added}, overwrote ${imported.replaced}, skipped ${imported.skipped} | auto-backed up`, "ok");
    } catch (importError) {
      setText(error, importError.message);
      confirm.disabled = false;
    }
  }, "bpi-primary");
  if (report.invalid) {
    confirm.disabled = true;
    setText(error, "Import file contains invalid entries missing English or Chinese; please fix the file first.");
  }
  actions.append(button("Cancel", close), confirm);
  modal.appendChild(actions);
  shade.appendChild(modal);
  document.body.appendChild(shade);
  shade.addEventListener("mousedown", (event) => { if (event.target === shade) close(); });
  modal.addEventListener("mousedown", (event) => event.stopPropagation());
}

// 设置面板每一项 = 名称列 + 控件列，名称列宽度跟着设置项名字长短走：
// 插件这两项一个「通用」一个「助手设置」，字数不同，右边的内容就被推得差了一格。
// CSS 里已经用 :has() 处理过一次，这里再兜一次——面板重建后内联样式会丢，
// 而设置面板每次打开都会重新调用下面的 control，正好顺势对齐一次。
// 只认「恰好两列、且第二列装着我们内容」的那一行，结构对不上就不动，免得误伤别的元素。
function alignSettingRow(node) {
  let row = node.parentElement;
  while (row && row !== document.body) {
    if (row.children.length === 2 && row.children[1].contains(node)) break;
    row = row.parentElement;
  }
  if (!row || row === document.body) return;
  const [name, control] = row.children;
  name.style.display = "none";
  control.style.flex = "1 1 0%";
  control.style.minWidth = "0";
  // ComfyUI 给控件列自带 justify-end：宽度一占满，它反而把内容整个推到右边。
  // 改回靠左，并让包着我们的那一层也占满，否则内容仍会缩在右侧。
  control.style.justifyContent = "flex-start";
  if (node.parentElement && node.parentElement !== control) {
    node.parentElement.style.flex = "1 1 0%";
    node.parentElement.style.minWidth = "0";
  }
}

function alignWhenMounted(node, frames = 30) {
  if (node.isConnected) {
    alignSettingRow(node);
    return;
  }
  if (frames > 0) requestAnimationFrame(() => alignWhenMounted(node, frames - 1));
}

// 外观 / 语言从助手设置里拆出来，和它并列挂在「设置」面板的插件分类下。
// 改动立刻生效并单独保存，不需要去点助手设置的保存按钮。
let appearanceSettingsNode = null;

function appearanceControl() {
  if (appearanceSettingsNode) {
    alignWhenMounted(appearanceSettingsNode);
    return appearanceSettingsNode;
  }
  appearanceSettingsNode = element("div", "bpi-settings-form");
  const loading = element("div", "bpm-loading", "Loading settings...");
  appearanceSettingsNode.appendChild(loading);
  buildAppearanceForm(appearanceSettingsNode, loading);
  alignWhenMounted(appearanceSettingsNode);
  return appearanceSettingsNode;
}

// 「说明」单独一页，挂在插件分类下的第一项，不属于通用或助手设置
let noticeSettingsNode = null;

function noticeControl() {
  if (noticeSettingsNode) {
    alignWhenMounted(noticeSettingsNode);
    return noticeSettingsNode;
  }
  noticeSettingsNode = element("div", "bpi-settings-form");
  const text = element("div", "", "说明：设置页正在重构，近期加入了不少功能，部分位置可能还会调整。");
  text.style.lineHeight = "1.9";
  text.style.fontSize = "13px";
  const second = element("div", "", "使用中遇到问题或有建议，欢迎在 GitHub 提 issue；给你带来的不便，还请谅解。");
  second.style.marginTop = "6px";
  second.style.lineHeight = "1.9";
  second.style.fontSize = "13px";
  noticeSettingsNode.append(text, second);
  alignWhenMounted(noticeSettingsNode);
  return noticeSettingsNode;
}

// 通用页里的「节点」折叠块：点击跟随、上游超时、撤销快捷键
function createNodeSettingsFold(followRow, followNote) {
  const fold = element("details", "bpi-fold");
  fold.style.gridColumn = "1 / -1";
  const body = element("div", "bpi-fold-body");
  const form = element("form", "bpi-form");

  const timeoutLabel = element("label", "", "上游接管超时");
  const timeoutInput = element("input");
  timeoutInput.type = "number";
  timeoutInput.min = "3";
  timeoutInput.max = "600";
  timeoutInput.step = "1";
  timeoutInput.value = "20";
  const timeoutNote = element("div", "bpi-config-note", "上游文本到达后，若这么多秒内没有被接管，就按原文自动透传。默认 20 秒。");
  timeoutNote.style.gridColumn = "1 / -1";

  const undoLabel = element("label", "", "撤销快捷键");
  const undoSelect = element("select");
  for (const { id, label } of undoComboOptions()) {
    const option = element("option", "", label);
    option.value = id;
    undoSelect.appendChild(option);
  }
  undoSelect.value = undoComboId();
  undoSelect.addEventListener("change", () => {
    setUndoCombo(undoSelect.value);
    // 侧边栏那行提示立刻跟着改，不用等面板重建
    const hint = document.getElementById("bpi-undo-hint");
    if (hint) hint.textContent = `插件撤销：${undoComboLabel()}+Z（重做：${undoComboLabel()}+Y）`;
  });
  const undoNote = element("div", "bpi-config-note", "撤销 = 所选组合 + Z，重做 = 组合 + Y。Ctrl+Z 留给 ComfyUI 画布自己的撤销。");
  undoNote.style.gridColumn = "1 / -1";

  const actions = element("div", "bpi-modal-actions");
  // 这一块在 .bpi-form（两列 grid）里，按钮行要横跨整行，否则只占右边窄窄一列
  actions.style.gridColumn = "1 / -1";
  const status = element("span", "bpi-config-note");
  const saveButton = button("保存", async () => {
    saveButton.disabled = true;
    try {
      const response = await bpiFetch("/bpi/upstream/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ timeout_seconds: Number(timeoutInput.value) }),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok || !payload?.success) throw new Error(payload?.error || "保存失败");
      setText(status, "已保存");
      status.dataset.kind = "ok";
    } catch (failure) {
      setText(status, failure.message);
      status.dataset.kind = "error";
    } finally {
      saveButton.disabled = false;
    }
  }, "bpi-primary");
  actions.append(saveButton, status);

  form.append(timeoutLabel, timeoutInput, timeoutNote, undoLabel, undoSelect, undoNote, actions);
  body.append(followRow, followNote, form);
  fold.append(element("summary", "", "节点"), body);

  bpiFetch("/bpi/upstream/config")
    .then((response) => response.json())
    .then((payload) => {
      if (payload?.success) timeoutInput.value = String(payload.data?.timeout_seconds ?? 20);
    })
    .catch(() => {
      // 读不到就保持默认 20
    });
  return fold;
}

async function buildAppearanceForm(host, loading) {
  let config;
  try {
    config = await getAssistantConfig();
  } catch (error) {
    setText(loading, error.message);
    loading.classList.add("bpi-danger-text");
    return;
  }
  loading.remove();
  const form = element("form", "bpi-form");
  const status = element("div", "bpi-status");
  status.style.gridColumn = "1 / -1";

  const appearanceLabel = element("label", "", "Appearance");
  const appearanceSelect = element("select");
  for (const [value, label] of [
    ["auto", "Follow ComfyUI"],
    ["dark", "Dark"],
    ["light", "Light"],
  ]) {
    const option = element("option", "", label);
    option.value = value;
    appearanceSelect.appendChild(option);
  }
  appearanceSelect.value = config.appearance || "auto";
  form.append(appearanceLabel, appearanceSelect);

  // 界面语言：auto 跟随 ComfyUI 的 Comfy.Locale，zh / en 强制指定
  const languageLabel = element("label", "", "Language");
  const languageSelect = element("select");
  for (const [value, label] of [
    ["auto", "Follow ComfyUI language setting"],
    ["zh", "Chinese"],
    ["en", "English"],
  ]) {
    const option = element("option", "", label);
    option.value = value;
    languageSelect.appendChild(option);
  }
  languageSelect.value = config.language || "auto";
  const languageNote = element("div", "bpi-config-note", "Choose the language for this plugin's own panels. \"Follow ComfyUI\" reads the ComfyUI language setting; \"Chinese\" and \"English\" force one. Applied to open panels right away; reload the page if anything still shows the old language.");
  languageNote.style.gridColumn = "1 / -1";
  // 「跟随选中节点」直接长在「通用」这一项里，排在语言设置下面。
  // 单独注册成一个设置项的话，ComfyUI 会按分类名给各项排序，怎么调都排不到想要的位置。
  const followRow = element("label", "bpi-switch-row bpi-switch-accent");
  followRow.style.gridColumn = "1 / -1";
  const followToggle = element("input", "bpi-switch");
  followToggle.type = "checkbox";
  followToggle.checked = followSelectionEnabled();
  const followTrack = element("span", "bpi-switch-track");
  followTrack.appendChild(element("span", "bpi-switch-thumb"));
  followRow.append(followToggle, followTrack, element("span", "bpi-switch-text", "点击节点时跟随切换"));
  followToggle.addEventListener("change", () => setFollowSelectionEnabled(followToggle.checked));
  const followNote = element("div", "bpi-config-note", "开：在画布上点一个「双语提示词检查器」节点，侧边栏的「标签管理」就切到它。关：只能在「标签管理」的节点下拉里手动选。");
  followNote.style.gridColumn = "1 / -1";
  // 问候/提醒：独立的右上角通知，自己的开关；右边的「测试」用来立刻看效果（以后会删）
  const greetLine = element("div", "bpi-switch-line");
  greetLine.style.gridColumn = "1 / -1";
  const greetRow = element("label", "bpi-switch-row bpi-switch-accent");
  const greetToggle = element("input", "bpi-switch");
  greetToggle.type = "checkbox";
  greetToggle.checked = greetingEnabled();
  const greetTrack = element("span", "bpi-switch-track");
  greetTrack.appendChild(element("span", "bpi-switch-thumb"));
  greetRow.append(greetToggle, greetTrack, element("span", "bpi-switch-text", "显示问候与提醒"));
  greetToggle.addEventListener("change", () => setGreetingEnabled(greetToggle.checked));
  // 规则直接内联展开：弹窗在这里会被 ComfyUI 的设置面板压住，输入框点不动
  // 每次进入时问候：固定文案，按时段挑一段，不走 AI
  const welcomeRow = element("label", "bpi-switch-row bpi-switch-accent");
  const welcomeToggle = element("input", "bpi-switch");
  welcomeToggle.type = "checkbox";
  welcomeToggle.checked = welcomeEnabled();
  const welcomeTrack = element("span", "bpi-switch-track");
  welcomeTrack.appendChild(element("span", "bpi-switch-thumb"));
  welcomeRow.append(welcomeToggle, welcomeTrack, element("span", "bpi-switch-text", "每次进入时问候"));
  welcomeToggle.addEventListener("change", () => setWelcomeEnabled(welcomeToggle.checked));

  // 失败安慰 / 静默招呼：开关一点就存，不用进去点保存
  const makeSideSwitch = (text, rule, extraNodes = [], save) => {
    const row = element("label", "bpi-switch-row bpi-switch-accent");
    const toggle = element("input", "bpi-switch");
    toggle.type = "checkbox";
    const track = element("span", "bpi-switch-track");
    track.appendChild(element("span", "bpi-switch-thumb"));
    row.append(toggle, track, element("span", "bpi-switch-text", text), ...extraNodes);
    toggle.addEventListener("change", async () => {
      try {
        if (save) await save(toggle.checked);
        else await setGreetingRule(rule, toggle.checked);
        restartGreetingAutoTimer();
      } catch (failure) {
        toggle.checked = !toggle.checked;
        notify(failure.message, "error");
      }
    });
    return { row, toggle };
  };
  // 「默认的嘴有点毒」：内置的安慰文案是会吐槽的，先说一声，别指望它一定哄人
  const errorTone = element("span", "bpi-help", "!");
  errorTone.appendChild(element("span", "bpi-help-pop", "默认的嘴有点毒"));
  const errorSwitch = makeSideSwitch("生成失败时安慰一下", "error_rule", [errorTone]);
  const idleSwitch = makeSideSwitch("静下来时招呼一声", "idle_rule");
  // 省 AI Token：改用紧凑版文案，和统一人格底色互斥
  const saveTokensHelp = element("span", "bpi-help", "?");
  saveTokensHelp.appendChild(element("span", "bpi-help-pop",
    "开启后改用精简版问候提示词（data/greeting_compact.json），每次请求更省 token。\n"
    + "为保证省 token 的效果，会同时关闭统一人格底色；反过来打开人格底色也会把它关掉。\n"
    + "代价：语气更朴素，界面上改过的文案在这个模式下不生效。"));
  const saveTokensSwitch = makeSideSwitch("省 AI Token", "save_tokens", [saveTokensHelp], setSaveTokens);
  // 统一人格底色：开关只管开合，具体内容在「问候的 AI」下面那块折叠里
  const personaSwitch = makeSideSwitch("统一人格底色", "persona");

  // 请求：按「设置」里写的要求现问一次 AI，结果直接弹成右上角那张卡
  const greetRequest = button("请求", async () => {
    const card = startGreeting({ title: "正在生成" });
    try {
      const { title, body } = await generateGreeting();
      card.setTitle(title);
      card.finish(body);
    } catch (failure) {
      // 失败不占着卡片：直接收掉，用右上角通知说明原因
      card.dismiss();
      notify(failure.message || "请求失败", "error");
    }
  }, "bpi-mini");
  greetLine.append(greetRow, greetRequest);
  // 包成折叠块：以后生成张数、运行时长、日志这些都往这里塞
  const greetFold = element("details", "bpi-fold");
  greetFold.style.gridColumn = "1 / -1";
  const greetFoldBody = element("div", "bpi-fold-body");
  const greetPersonaPanel = createGreetingPersonaPanel();
  greetPersonaPanel.hidden = true;
  const greetAiPanel = createGreetingAiPanel();
  const greetAutoPanel = createGreetingAutoPanel();
  const greetOtherPanel = createGreetingOtherPanel();
  // 省 token 开着时人格底色只是「暂时让位」：变淡 + 提示，但仍然可以点 ——
  // 点一下就会把省 AI Token 关掉、切回人格底色。锁死（disabled）不是这里的语义。
  const setPersonaDimmed = (dimmed) => {
    personaSwitch.row.classList.toggle("is-muted", dimmed);
    personaSwitch.row.title = dimmed ? "点一下会关掉省 AI Token，切到统一人格底色" : "";
  };
  const syncPersonaBlock = () => {
    const dimmed = saveTokensSwitch.toggle.checked;
    setPersonaDimmed(dimmed);
    greetPersonaPanel.hidden = dimmed || !personaSwitch.toggle.checked;
  };
  saveTokensSwitch.toggle.addEventListener("change", () => {
    if (saveTokensSwitch.toggle.checked) personaSwitch.toggle.checked = false;
    syncPersonaBlock();
  });
  personaSwitch.toggle.addEventListener("change", () => {
    if (personaSwitch.toggle.checked && saveTokensSwitch.toggle.checked) {
      // 程序赋值 checked 不会触发 change，所以这里手动把它落库并取消勾选
      saveTokensSwitch.toggle.checked = false;
      setSaveTokens(false).catch(() => {});
    }
    syncPersonaBlock();
  });
  // 编辑区紧跟开关行：展开「问候的 AI」「自动提示」也不会把输入框挤到看不见
  greetFoldBody.append(
    greetLine,
    saveTokensSwitch.row,
    personaSwitch.row,
    welcomeRow,
    errorSwitch.row,
    idleSwitch.row,
    greetAiPanel,
    greetPersonaPanel,
    greetAutoPanel,
    greetOtherPanel,
  );
  loadGreetingConfig()
    .then((config) => {
      errorSwitch.toggle.checked = config.error_rule?.enabled === true;
      idleSwitch.toggle.checked = config.idle_rule?.enabled === true;
      saveTokensSwitch.toggle.checked = config.save_tokens === true;
      personaSwitch.toggle.checked = config.persona?.enabled === true;
      syncPersonaBlock();
    })
    .catch(() => {});
  greetFold.append(element("summary", "", "问候与提醒"), greetFoldBody);
  const nodeFold = createNodeSettingsFold(followRow, followNote);
  form.append(languageLabel, languageSelect, languageNote, nodeFold, greetFold, status);

  restartGreetingAutoTimer();
  // 开：操作提示改成右上角弹窗；关：还是写回明细表上方那条状态文字
  const fold = element("details", "bpi-fold");
  const foldBody = element("div", "bpi-fold-body");
  // 最上面一个总开关：一次把下面这几个弹窗 / 提示条 / 预览 / 动画全打开或全关掉
  const masterRow = element("label", "bpi-switch-row bpi-switch-accent");
  const masterSwitch = element("input", "bpi-switch");
  masterSwitch.type = "checkbox";
  const masterTrack = element("span", "bpi-switch-track");
  masterTrack.appendChild(element("span", "bpi-switch-thumb"));
  masterRow.append(masterSwitch, masterTrack, element("span", "bpi-switch-text", "全部开启"));
  const masterNote = element("div", "bpi-fold-note", "小孩子才做选择，大人当然选择全都要！😁");
  const masterNoteTail = element("div", "bpi-fold-note", "如果显存不够，或者电脑资源比较紧张，可以适当开启或关闭。动画会吃一小部分电脑性能。");
  const popupRow = element("label", "bpi-switch-row bpi-switch-accent");
  const popupSwitch = element("input", "bpi-switch");
  popupSwitch.type = "checkbox";
  popupSwitch.checked = notifyEnabled();
  const popupTrack = element("span", "bpi-switch-track");
  popupTrack.appendChild(element("span", "bpi-switch-thumb"));
  popupRow.append(popupSwitch, popupTrack, element("span", "bpi-switch-text", "Notification popup (top right)"));
  popupSwitch.addEventListener("change", () => {
    setNotifyEnabled(popupSwitch.checked);
    setText(status, popupSwitch.checked ? "Notifications moved to the top-right popup" : "Notifications back in the status bar");
    status.dataset.kind = "ok";
  });
  // 右下角那套也一样给个总开关：关掉就退回状态栏，电脑省一点开销
  const toastRow = element("label", "bpi-switch-row bpi-switch-accent");
  const toastSwitch = element("input", "bpi-switch");
  toastSwitch.type = "checkbox";
  toastSwitch.checked = toastEnabled();
  const toastTrack = element("span", "bpi-switch-track");
  toastTrack.appendChild(element("span", "bpi-switch-thumb"));
  toastRow.append(toastSwitch, toastTrack, element("span", "bpi-switch-text", "Bottom-right toast"));
  toastSwitch.addEventListener("change", () => {
    setToastEnabled(toastSwitch.checked);
    setText(status, toastSwitch.checked ? "Bottom-right toast on" : "Bottom-right toast off");
    status.dataset.kind = "ok";
  });
  // 拖动实时预览：默认关，节点标签区和明细表各一个开关，互不影响
  const nodeDragRow = element("label", "bpi-switch-row bpi-switch-accent");
  const nodeDragSwitch = element("input", "bpi-switch");
  nodeDragSwitch.type = "checkbox";
  nodeDragSwitch.checked = dragPreviewNodeEnabled();
  const nodeDragTrack = element("span", "bpi-switch-track");
  nodeDragTrack.appendChild(element("span", "bpi-switch-thumb"));
  nodeDragRow.append(nodeDragSwitch, nodeDragTrack, element("span", "bpi-switch-text", "拖动实时预览（节点标签区）"));
  nodeDragSwitch.addEventListener("change", () => {
    setDragPreviewNodeEnabled(nodeDragSwitch.checked);
    setText(status, nodeDragSwitch.checked ? "节点标签区拖动实时预览已开" : "节点标签区拖动实时预览已关");
    status.dataset.kind = "ok";
  });
  const tableDragRow = element("label", "bpi-switch-row bpi-switch-accent");
  const tableDragSwitch = element("input", "bpi-switch");
  tableDragSwitch.type = "checkbox";
  tableDragSwitch.checked = dragPreviewTableEnabled();
  const tableDragTrack = element("span", "bpi-switch-track");
  tableDragTrack.appendChild(element("span", "bpi-switch-thumb"));
  tableDragRow.append(tableDragSwitch, tableDragTrack, element("span", "bpi-switch-text", "拖动实时预览（明细表）"));
  tableDragSwitch.addEventListener("change", () => {
    setDragPreviewTableEnabled(tableDragSwitch.checked);
    setText(status, tableDragSwitch.checked ? "明细表拖动实时预览已开" : "明细表拖动实时预览已关");
    status.dataset.kind = "ok";
  });
  const nodeDragNote = element("div", "bpi-fold-note", "开：按住标签会浮起来跟着鼠标走，原位留一个空位，其余标签像手机桌面挪图标那样平滑让开；松手才真正改写提示词，只留一条撤销记录。每次拖动都要量一遍布局，提示词很长时会多花一点 CPU，受不了就关掉。");
  const tableDragNote = element("div", "bpi-fold-note", "同上，但只管明细表里的拖动（拖行首的 ⠿ 手柄）。两个开关各管一处，互不影响。");
  const deleteAnimRow = element("label", "bpi-switch-row bpi-switch-accent");
  const deleteAnimSwitch = element("input", "bpi-switch");
  deleteAnimSwitch.type = "checkbox";
  deleteAnimSwitch.checked = deleteAnimNodeEnabled();
  const deleteAnimTrack = element("span", "bpi-switch-track");
  deleteAnimTrack.appendChild(element("span", "bpi-switch-thumb"));
  deleteAnimRow.append(deleteAnimSwitch, deleteAnimTrack, element("span", "bpi-switch-text", "标签增删动画（节点标签区）"));
  deleteAnimSwitch.addEventListener("change", () => {
    setDeleteAnimNodeEnabled(deleteAnimSwitch.checked);
    setText(status, deleteAnimSwitch.checked ? "节点标签区增删动画已开" : "节点标签区增删动画已关");
    status.dataset.kind = "ok";
  });
  const deleteAnimNote = element("div", "bpi-fold-note", "开：删标签时那张卡先被一个大 X 划掉，接着整块从右往左擦走，然后再消失（约 0.9 秒，这期间那张卡点不动）；添加标签时新卡片从左往右展开，旁边的标签滑开让位。关掉就是原来那样：点一下直接没、加一个直接出现。");
  const foldNote = element("div", "bpi-fold-note", "Operation results show as a popup in the top-right corner instead of the status line.");
  const toastNote = element("div", "bpi-fold-note", "Per-operation feedback (translation, tag edits, duplicate toggle) shows as a small bar stacked in the bottom-right corner. Turn it off to keep everything in the status line and save a bit of CPU.");
  // 总开关最后绑定：这时下面几个子开关都已经建好。
  // 打开 = 五个全开；关掉 = 五个全关。单独动某个子开关时，总开关跟着反映"是不是全开着"
  const effectSwitches = [
    [popupSwitch, setNotifyEnabled],
    [toastSwitch, setToastEnabled],
    [nodeDragSwitch, setDragPreviewNodeEnabled],
    [tableDragSwitch, setDragPreviewTableEnabled],
    [deleteAnimSwitch, setDeleteAnimNodeEnabled],
  ];
  const syncMasterSwitch = () => {
    masterSwitch.checked = effectSwitches.every(([input]) => input.checked);
  };
  syncMasterSwitch();
  masterSwitch.addEventListener("change", () => {
    const next = masterSwitch.checked;
    for (const [input, setter] of effectSwitches) {
      input.checked = next;
      setter(next);
    }
    setText(status, next ? "通知弹窗、提示条、拖动预览和增删动画已全部开启" : "已全部关闭，提示退回状态栏，动画也不再播放");
    status.dataset.kind = "ok";
  });
  for (const [input] of effectSwitches) input.addEventListener("change", syncMasterSwitch);
  foldBody.append(masterRow, masterNote, masterNoteTail, popupRow, foldNote, toastRow, toastNote, nodeDragRow, nodeDragNote, tableDragRow, tableDragNote, deleteAnimRow, deleteAnimNote);
  fold.append(element("summary", "", "通知弹窗及实时动画预览"), foldBody);
  form.appendChild(fold);

  host.appendChild(form);

  // 只提交这两项：后端 update 对没给的字段一律保留原值，不会动翻译服务和密钥
  const save = async () => {
    try {
      const saved = await saveAssistantConfig({ appearance: appearanceSelect.value, language: languageSelect.value });
      applyBpiAppearance(saved.appearance);
      setLanguageMode(saved.language);
      setText(status, "Appearance and language saved");
      status.dataset.kind = "ok";
    } catch (saveError) {
      setText(status, saveError.message);
      status.dataset.kind = "error";
    }
  };
  appearanceSelect.addEventListener("change", save);
  languageSelect.addEventListener("change", save);
}

// 「跟随选中节点」：试验开关，单独一项设置，不和外观那块混在一起。
// 存在本机 localStorage 里，不走后端配置——它只管这一台机器上的操作习惯。
// 开关本体长在「通用」那一项里（见 buildAppearanceForm），这里只管读写状态
function followSelectionEnabled() {
  try {
    return localStorage.getItem(FOLLOW_SELECTION_KEY) === "1";
  } catch {
    return false;
  }
}

function setFollowSelectionEnabled(enabled) {
  try {
    localStorage.setItem(FOLLOW_SELECTION_KEY, enabled ? "1" : "0");
  } catch (error) {
    console.warn("[BilingualPromptInspector] Failed to save the follow-selection switch", error);
  }
}

// 助手设置直接长在 ComfyUI「设置」面板里（入口见下方 registerExtension 的 settings），
// 这一个函数返回的就是设置项右侧那块控件。
// 面板每次渲染都会重建控件容器，所以整块 DOM 只建一次后复用，输入到一半的内容不会丢。
let assistantSettingsNode = null;

function assistantSettingsControl() {
  if (assistantSettingsNode) {
    alignWhenMounted(assistantSettingsNode);
    return assistantSettingsNode;
  }
  assistantSettingsNode = element("div", "bpi-settings-form");
  const loading = element("div", "bpm-loading", "Loading settings...");
  assistantSettingsNode.appendChild(loading);
  buildAssistantForm(assistantSettingsNode, loading);
  alignWhenMounted(assistantSettingsNode);
  return assistantSettingsNode;
}

async function buildAssistantForm(host, loading) {
  let config;
  try {
    config = await getAssistantConfig();
  } catch (error) {
    setText(loading, error.message);
    loading.classList.add("bpi-danger-text");
    return;
  }
  applyBpiAppearance(config.appearance);
  loading.remove();
  const form = element("form", "bpi-form");
  form.addEventListener("submit", (event) => event.preventDefault());
  const error = element("div", "bpi-status");
  error.style.gridColumn = "1 / -1";

  // 翻译服务：翻译/解释按此选择；“翻译并优化”“优化”恒走 AI
  const serviceLabel = element("label", "", "Translation Service");
  const service = element("select");
  for (const [value, label] of [
    ["dictionary", "Dictionary only (no API)"],
    ["baidu", "Baidu Translate"],
    ["openai_compatible", "OpenAI-compatible API"],
    ["ollama", "Ollama (local)"],
  ]) {
    const option = element("option", "", label);
    option.value = value;
    service.appendChild(option);
  }
  // 后端已把旧的 "ai" 拆成两个具体服务；这里再兜一次，避免下拉落空
  service.value = config.translate_service === "ai" ? config.ai_provider || "openai_compatible" : config.translate_service;
  form.append(serviceLabel, service);
  const serviceNote = element("div", "bpi-config-note", 'Only this service\'s settings are shown below. "Translate & Optimize" and "Optimize" always use AI: choose OpenAI-compatible API or Ollama above to configure or test them. Switching service never clears saved keys.');
  serviceNote.style.gridColumn = "1 / -1";
  form.append(serviceNote);

  // 按翻译服务分组显示：隐藏的字段不提交也不清空，切换前后值都在
  const baiduOnly = [];
  // AI 两个后端各一组：地址规则不同（Ollama 只认本机，OpenAI 远端必须 https），
  // 规则也各一套 —— 本地小模型和云端大模型要写的提示词不一样
  const openaiOnly = [];
  const ollamaOnly = [];
  // AI 整段（标题 + 后端下拉 + 两套具体配置 + 规则）只在翻译服务就是 AI 时出现；
  // 选词库 / 百度时一段都不显示，但优化仍会走上次选过的那个后端
  const aiOnly = [];
  // 翻译服务里属于 AI 的两个值：选了它们，翻译服务自己就是 AI 后端
  const AI_SERVICES = new Set(["openai_compatible", "ollama"]);
  const currentBackend = () => (AI_SERVICES.has(service.value) ? service.value : aiProvider.value);
  const addField = (list, ...args) => {
    const input = field(form, ...args);
    list.push(form.querySelector(`label[for="${input.id}"]`), input);
    return input;
  };
  // 模型名称这一行：输入框照旧可以手写，旁边的按钮去问一次服务端有哪些模型。
  // 候选不放在原生 datalist 里 —— Chrome 只有在输入框里打字时才弹，空着聚焦点不开，
  // 而 ComfyUI 设置面板里又容易被裁剪。改成行下方内联展开的候选列表，点得到也看得清。
  const addModelRow = (list, name, value, placeholder, options) => {
    const label = element("label", "", "Model Name");
    label.htmlFor = `bpi-field-${name}`;
    const input = element("input");
    input.id = label.htmlFor;
    input.name = name;
    input.value = value ?? "";
    setPlaceholder(input, placeholder);
    const picks = element("div", "bpi-model-picks bpi-hidden");
    // 设置表单是两列 grid（标签 78px + 控件），候选列表要横跨整行，否则会缩到左边那一列里
    picks.style.gridColumn = "1 / -1";
    let models = null;
    const trigger = button("Fetch Models", () => pick());
    const line = element("div", "bpi-model-line");
    line.append(input, trigger);
    form.append(label, line, picks);
    list.push(label, line, picks);
    const countLabel = () => (models ? `Fetch Models (${models.length})` : "Fetch Models");
    const closePicks = () => {
      picks.replaceChildren();
      picks.classList.add("bpi-hidden");
    };
    const openPicks = () => {
      picks.replaceChildren();
      for (const model of models ?? []) {
        const item = element("button", "bpi-model-pick", model);
        item.type = "button";
        setTitle(item, "Use this model");
        item.addEventListener("click", (event) => {
          event.preventDefault();
          event.stopPropagation();
          input.value = model;
          input.dispatchEvent(new Event("change", { bubbles: true }));
          picks.classList.add("bpi-hidden");
        });
        picks.appendChild(item);
      }
      picks.classList.toggle("bpi-hidden", !models?.length);
    };
    const forget = () => {
      models = null;
      closePicks();
      setText(trigger, countLabel());
    };
    // 地址改了就地作废：候选里不能留着上一个地址的模型
    options.baseUrl().addEventListener("change", forget);
    const pick = async () => {
      trigger.disabled = true;
      setText(trigger, models ? countLabel() : "Fetching...");
      try {
        const url = options.baseUrl().value.trim();
        const keyInput = options.apiKey();
        models = await listAssistantModels({
          backend: options.backend,
          base_url: url,
          api_key: keyInput ? keyInput.value.trim() : "",
        });
        setText(trigger, countLabel());
        openPicks();
        setText(error, `Fetched ${models.length} models`);
        error.dataset.kind = "ok";
      } catch (fetchError) {
        closePicks();
        setText(trigger, countLabel());
        setText(error, fetchError.message);
        error.dataset.kind = "error";
      } finally {
        trigger.disabled = false;
      }
    };
    return input;
  };
  // 清除已保存的密钥：开关样式，打开后要保存才生效。返回的 input 上挂了整行（`.row`）
  const clearSwitch = (labelText) => {
    const row = element("label", "bpi-switch-row");
    const input = element("input");
    input.type = "checkbox";
    const track = element("span", "bpi-switch-track");
    track.appendChild(element("span", "bpi-switch-thumb"));
    row.append(input, track, element("span", "bpi-switch-text", labelText), element("span", "bpi-switch-hint", "Takes effect after saving"));
    input.row = row;
    return input;
  };

  // 百度翻译（独立留存，切翻译服务不清）
  const baiduHead = element("div", "bpm-toolbar");
  baiduHead.style.gridColumn = "1 / -1";
  baiduHead.append(element("strong", "", "Baidu Translate"));
  form.append(baiduHead);
  baiduOnly.push(baiduHead);
  const baiduAppId = addField(baiduOnly, "APP ID", "assistant-baidu-appid", config.baidu_appid, 'Baidu Cloud "General Text Translation" APP ID');
  const baiduSecretKey = addField(baiduOnly, "Secret Key", "assistant-baidu-secret", "", config.baidu_secret_key_configured ? "Saved; leave empty to keep" : 'Baidu Cloud "General Text Translation" Secret Key');
  baiduSecretKey.type = "password";
  const clearBaiduSecretKey = clearSwitch("Clear saved Baidu secret");
  const baiduSpacer = element("span");
  form.append(baiduSpacer, clearBaiduSecretKey.row);
  baiduOnly.push(baiduSpacer, clearBaiduSecretKey.row);
  const baiduQps = addField(baiduOnly, "QPS (requests/second)", "assistant-baidu-qps", config.baidu_qps ?? 1, "1");
  baiduQps.type = "number";
  baiduQps.min = "0.1";
  baiduQps.max = "50";
  baiduQps.step = "0.5";
  const baiduQpsHelp = [
    "Baidu rate-limits General Text Translation by account tier. Enter your tier's number and the plugin queues requests to match:",
    "· Unverified / Standard: 1",
    "· Personal verified: 10",
    "· Enterprise verified: higher, see the Baidu AI Cloud console",
    "Find your tier under Baidu AI Cloud → Machine Translation → General Text Translation.",
    "Too high and Baidu still returns 54003 (too many requests); too low is only slower, never an error.",
    "If unsure, use 1.",
  ].join("\n");
  form.querySelector('label[for="bpi-field-assistant-baidu-qps"]')?.appendChild(helpMark(baiduQpsHelp));
  const baiduQpsNote = element("div", "bpi-config-note", "How many requests per second Baidu may receive at most. Batch translation queues by this value and never exceeds it.");
  baiduQpsNote.style.gridColumn = "1 / -1";
  form.append(baiduQpsNote);
  baiduOnly.push(baiduQpsNote);

  // AI 服务（优化恒走它；翻译在选 AI 时也走它）
  const aiHead = element("div", "bpm-toolbar");
  aiHead.style.gridColumn = "1 / -1";
  aiHead.append(element("strong", "", "AI Service (Translate & Optimize / Optimize / AI Translate)"));
  form.append(aiHead);
  aiOnly.push(aiHead);
  const aiProviderLabel = element("label", "", "AI Backend");
  const aiProvider = element("select");
  for (const [value, label] of [["openai_compatible", "OpenAI-compatible API"], ["ollama", "Ollama (local)"]]) {
    const option = element("option", "", label);
    option.value = value;
    aiProvider.appendChild(option);
  }
  aiProvider.value = config.ai_provider;
  form.append(aiProviderLabel, aiProvider);
  aiOnly.push(aiProviderLabel, aiProvider);

  // OpenAI 兼容：远端必须 https，本机回环才允许 http
  const openaiHead = element("div", "bpm-toolbar");
  openaiHead.style.gridColumn = "1 / -1";
  openaiHead.append(element("strong", "", "OpenAI-compatible API"));
  form.append(openaiHead);
  openaiOnly.push(openaiHead);
  // 接口相关的字段收进折叠块，和下面的「AI 规则」平级
  const openaiApiFold = element("details", "bpi-fold");
  openaiApiFold.style.gridColumn = "1 / -1";
  const openaiApiBody = element("div", "bpi-fold-body");
  const openaiApiGrid = element("div", "bpi-form");
  openaiApiBody.append(openaiApiGrid);
  openaiApiFold.append(element("summary", "", "接口配置"), openaiApiBody);
  form.append(openaiApiFold);
  openaiOnly.push(openaiApiFold);
  const openaiApiStart = openaiOnly.length;

  const openaiBaseUrl = addField(openaiOnly, "API URL", "assistant-openai-base-url", config.openai_base_url, "https://host/v1");
  const openaiApiKey = addField(openaiOnly, "API Key", "assistant-openai-api-key", "", config.openai_api_key_configured ? "Saved; leave empty to keep" : "Optional for local LM Studio");
  openaiApiKey.type = "password";
  const clearApiKey = clearSwitch("Clear saved API Key");
  const apiKeySpacer = element("span");
  form.append(apiKeySpacer, clearApiKey.row);
  openaiOnly.push(apiKeySpacer, clearApiKey.row);
  const openaiModel = addModelRow(openaiOnly, "assistant-openai-model", config.openai_model, "provider model ID", {
    backend: "openai_compatible",
    baseUrl: () => openaiBaseUrl,
    apiKey: () => openaiApiKey,
  });
  const presetLine = element("div", "bpm-toolbar");
  presetLine.style.gridColumn = "1 / -1";
  const lmStudioPreset = button("Use LM Studio Local Preset", () => {
    aiProvider.value = "openai_compatible";
    openaiBaseUrl.value = "http://127.0.0.1:1234/v1";
    setText(error, "LM Studio default URL filled; select a loaded model ID, then Save & Test");
    error.dataset.kind = "ok";
  });
  presetLine.append(lmStudioPreset, element("span", "bpi-config-note", "Connects to localhost:1234 by default; no external API required."));
  form.append(presetLine);
  openaiOnly.push(presetLine);
  // 温度只标个「0–2」太省事：两端各是什么效果说清楚，省得用户来回复试
  const TEMPERATURE_HINT = "温度范围 0 到 2：数值越低越稳定，同一输入更容易得到相同结果；越高越发散，可能更有想法，也更容易跑题。";
  const openaiTemperature = addField(openaiOnly, "Temperature", "assistant-openai-temperature", config.openai_temperature, "0–2");
  openaiTemperature.type = "number";
  openaiTemperature.min = "0";
  openaiTemperature.max = "2";
  openaiTemperature.step = "0.05";
  const openaiTempNote = element("div", "bpi-config-note", TEMPERATURE_HINT);
  openaiTempNote.style.gridColumn = "1 / -1";
  form.append(openaiTempNote);
  openaiOnly.push(openaiTempNote);
  const openaiTimeout = addField(openaiOnly, "Timeout (s)", "assistant-openai-timeout", config.openai_timeout_seconds, "5–600");
  openaiTimeout.type = "number";
  openaiTimeout.min = "5";
  openaiTimeout.max = "600";
  const openaiUrlNote = element("div", "bpi-config-note", "Remote addresses must use https; http is only accepted for this machine. Private, reserved and link-local addresses are rejected. Keys are never sent in clear text over the network.");
  openaiUrlNote.style.gridColumn = "1 / -1";
  form.append(openaiUrlNote);
  openaiOnly.push(openaiUrlNote);

  // Ollama：只允许本机回环，没有密钥
  // 把上面这些接口字段搬进折叠块（包含密钥行、模型行、预设按钮）
  openaiApiGrid.append(...openaiOnly.slice(openaiApiStart));

  const ollamaHead = element("div", "bpm-toolbar");
  ollamaHead.style.gridColumn = "1 / -1";
  ollamaHead.append(element("strong", "", "Ollama (local)"));
  form.append(ollamaHead);
  ollamaOnly.push(ollamaHead);
  const ollamaApiFold = element("details", "bpi-fold");
  ollamaApiFold.style.gridColumn = "1 / -1";
  const ollamaApiBody = element("div", "bpi-fold-body");
  const ollamaApiGrid = element("div", "bpi-form");
  ollamaApiBody.append(ollamaApiGrid);
  ollamaApiFold.append(element("summary", "", "接口配置"), ollamaApiBody);
  form.append(ollamaApiFold);
  ollamaOnly.push(ollamaApiFold);
  const ollamaApiStart = ollamaOnly.length;

  const ollamaBaseUrl = addField(ollamaOnly, "API URL", "assistant-ollama-base-url", config.ollama_base_url, "http://127.0.0.1:11434");
  const ollamaModel = addModelRow(ollamaOnly, "assistant-ollama-model", config.ollama_model, "e.g.: qwen3:8b", {
    backend: "ollama",
    baseUrl: () => ollamaBaseUrl,
    apiKey: () => null,
  });
  const ollamaPresetLine = element("div", "bpm-toolbar");
  ollamaPresetLine.style.gridColumn = "1 / -1";
  const ollamaPreset = button("Use Ollama Local Preset", () => {
    aiProvider.value = "ollama";
    ollamaBaseUrl.value = "http://127.0.0.1:11434";
    setText(error, "Ollama default URL filled; select a pulled model ID, then Save & Test");
    error.dataset.kind = "ok";
  });
  ollamaPresetLine.append(ollamaPreset, element("span", "bpi-config-note", "Connects to localhost:11434 by default; no external API required."));
  form.append(ollamaPresetLine);
  ollamaOnly.push(ollamaPresetLine);
  const ollamaTemperature = addField(ollamaOnly, "Temperature", "assistant-ollama-temperature", config.ollama_temperature, "0–2");
  ollamaTemperature.type = "number";
  ollamaTemperature.min = "0";
  ollamaTemperature.max = "2";
  ollamaTemperature.step = "0.05";
  const ollamaTempNote = element("div", "bpi-config-note", TEMPERATURE_HINT);
  ollamaTempNote.style.gridColumn = "1 / -1";
  form.append(ollamaTempNote);
  ollamaOnly.push(ollamaTempNote);
  const ollamaTimeout = addField(ollamaOnly, "Timeout (s)", "assistant-ollama-timeout", config.ollama_timeout_seconds, "5–600");
  ollamaTimeout.type = "number";
  ollamaTimeout.min = "5";
  ollamaTimeout.max = "600";
  const ollamaUrlNote = element("div", "bpi-config-note", "Ollama only accepts a loopback address on this machine; anything else is rejected before a request is sent.");
  ollamaUrlNote.style.gridColumn = "1 / -1";
  form.append(ollamaUrlNote);
  ollamaOnly.push(ollamaUrlNote);

  ollamaApiGrid.append(...ollamaOnly.slice(ollamaApiStart));

  // 规则：只有 AI 会读，两个后端各一套（server.py 按当前后端取对应的那套）
  const addRule = (list, labelText, value, container = form) => {
    const labelElement = element("label", "", labelText);
    const textarea = element("textarea");
    textarea.value = value;
    // 小圈挂在标签那一列的左下角：这条规则和所有预设（含内置默认）都对不上时显示
    const labelCell = element("div", "bpi-rule-label");
    const orphan = element("span", "bpi-rule-orphan", "*");
    setTitle(orphan, "这条规则不属于任何一个预设");
    labelCell.append(labelElement, orphan);
    container.append(labelCell, textarea);
    list.push(labelCell, textarea);
    textarea.orphanBadge = orphan;
    return textarea;
  };
  // 四条规则收进一个折叠块：默认收起，省得设置页太长
  const addRuleFold = (list, title, hint) => {
    const fold = element("details", "bpi-fold");
    fold.style.gridColumn = "1 / -1";
    const body = element("div", "bpi-fold-body");
    const toolbar = element("div", "bpm-toolbar");
    const grid = element("div", "bpi-form");
    body.append(toolbar);
    if (hint) body.append(element("div", "bpi-config-note", hint));
    body.append(grid);
    fold.append(element("summary", "", title), body);
    form.append(fold);
    list.push(fold);
    return { fold, body, toolbar, grid };
  };
  // 规则编辑和保存是两件事：改完不点保存，刷新或执行翻译时用的还是旧规则
  const RULE_SAVE_HINT = "修改需保存后生效；未保存的规则不会被使用";
  const openaiRulesFold = addRuleFold(openaiOnly, "AI 规则", RULE_SAVE_HINT);
  const ollamaRulesFold = addRuleFold(ollamaOnly, "AI 规则", RULE_SAVE_HINT);

  // 分类白名单：全局一份，两个后端共用。两个「词库优化规则」折叠块里各渲染一套控件，
  // 但都写回同一份 state —— 切后端时看到的是同一份清单，不会各改各的。
  const whitelistState = {
    enabled: Boolean(config.category_whitelist_enabled),
    names: (config.category_whitelist ?? []).map((name) => String(name).trim()).filter(Boolean),
    controls: [],
  };
  const updateWhitelist = (mutate) => {
    mutate(whitelistState.names);
    for (const control of whitelistState.controls) control.sync();
  };
  // 「默认」按这套填：都取自词库现成分类的名字，AI 归过去不用另造新分类
  const DEFAULT_CATEGORIES = ["质量", "人物数量", "人物", "表情", "姿势", "服装", "发型", "背景与环境", "光照", "构图", "风格", "负面词"];
  // 预取也是全局一份：逐条确认最费时间的是等 AI，提前把后面几条问好，
  // 翻到那里结果已经在手里。两个折叠块各渲染一套，共用同一份 state。
  const prefetchState = {
    enabled: config.category_prefetch_enabled !== false,
    count: Number(config.category_prefetch_count ?? 3) || 3,
    controls: [],
  };
  const clampPrefetch = (value) => Math.max(1, Math.min(10, Math.round(Number(value) || 3)));
  const buildPrefetchRow = () => {
    const row = element("div", "bpi-switch-line");
    const label = element("label", "bpi-switch-row bpi-switch-accent");
    const toggle = element("input", "bpi-switch");
    toggle.type = "checkbox";
    const track = element("span", "bpi-switch-track");
    track.appendChild(element("span", "bpi-switch-thumb"));
    label.append(toggle, track, element("span", "bpi-switch-text", "预先请求下几条"));
    const input = element("input", "bpi-mode");
    input.type = "number";
    input.min = "1";
    input.max = "10";
    input.step = "1";
    input.style.cssText = "width:64px;flex:none";
    row.append(label, input, element("span", "bpi-switch-text", "条"));
    const sync = () => {
      toggle.checked = prefetchState.enabled;
      input.value = String(prefetchState.count);
      input.disabled = !prefetchState.enabled;
    };
    toggle.addEventListener("change", () => {
      prefetchState.enabled = toggle.checked;
      for (const control of prefetchState.controls) control.sync();
    });
    input.addEventListener("input", () => {
      // 只记不归一：正在打「1」的时候改成「1」会把光标顶走，越界留到保存时夹
      prefetchState.count = Number(input.value) || prefetchState.count;
      for (const control of prefetchState.controls) {
        if (control.input !== input) control.sync();
      }
    });
    prefetchState.controls.push({ input, sync });
    sync();
    return row;
  };
  const buildWhitelistBlock = () => {
    const block = element("div");
    block.style.cssText = "display:flex;flex-direction:column;gap:8px";
    const row = element("div", "bpi-switch-line");
    const label = element("label", "bpi-switch-row bpi-switch-accent");
    const toggle = element("input", "bpi-switch");
    toggle.type = "checkbox";
    const track = element("span", "bpi-switch-track");
    track.appendChild(element("span", "bpi-switch-thumb"));
    label.append(toggle, track, element("span", "bpi-switch-text", "只用白名单分类"));
    row.appendChild(label);

    // 分类用胶囊摆出来：点一下选中（描边），选中之后「删除」才可用
    const wrap = element("div");
    wrap.style.cssText = "display:flex;flex-direction:column;gap:6px";
    const chips = element("div", "bpi-category-chips");
    // 输入行常驻，不再藏一个「添加」开关：回车或「确定」就加进去
    const selected = new Set();
    const adder = element("div", "bpi-model-line");
    const adderInput = element("input");
    adderInput.style.cssText = "width:148px;flex:none";
    setPlaceholder(adderInput, "分类名，回车添加");
    const adderConfirm = button("确定", () => commitAdd(), "bpi-mini bpi-primary");
    const removeButton = button("删除", () => removeSelected(), "bpi-mini bpi-danger");
    // 红底白字直接写内联：设置面板里 ComfyUI 自己的按钮样式会盖住我们这套类
    removeButton.style.cssText = "background-color:var(--bpi-danger-bg);border-color:var(--bpi-danger-border);color:#fff";
    // 「默认」= 填入一组现成的分类。走浏览器原生 confirm，和删个人词条那个是同一套：
    // 浏览器里是页面弹窗，Desktop 里是系统对话框
    const resetButton = button("默认", () => {
      if (!window.confirm("用默认分类替换当前清单？现有的会被覆盖。")) return;
      selected.clear();
      updateWhitelist((names) => names.splice(0, names.length, ...DEFAULT_CATEGORIES));
    }, "bpi-mini");
    adder.append(adderInput, adderConfirm, removeButton, resetButton);
    const note = element("div", "bpi-config-note");

    const renderChips = () => {
      // 被另一个折叠块删掉的项，别还当它是选中状态
      for (const name of [...selected]) if (!whitelistState.names.includes(name)) selected.delete(name);
      chips.replaceChildren();
      if (!whitelistState.names.length) {
        chips.appendChild(element("span", "bpi-config-note", "还没有分类，在下面的输入框里加一个"));
      }
      for (const name of whitelistState.names) {
        const chip = element("span", `bpi-category-chip${selected.has(name) ? " bpi-category-chip-on" : ""}`, name);
        chip.addEventListener("click", () => {
          if (selected.has(name)) selected.delete(name);
          else selected.add(name);
          renderChips();
        });
        chips.appendChild(chip);
      }
      removeButton.disabled = selected.size === 0;
    };

    const sync = () => {
      toggle.checked = whitelistState.enabled;
      wrap.style.display = whitelistState.enabled ? "flex" : "none";
      renderChips();
      setText(note, whitelistState.enabled
        ? "点胶囊选中，选中后才能删除；输入框可以一次粘多个，用逗号分隔。"
        : "关着：从词库现有分类里挑，AI 找不到合适的可以新建。");
    };

    const commitAdd = () => {
      const pieces = String(adderInput.value ?? "").split(/[\n,，、;；]+/)
        .map((piece) => piece.trim())
        .filter((piece) => piece && !whitelistState.names.includes(piece));
      if (!pieces.length) {
        adderInput.value = "";
        return;
      }
      adderInput.value = "";
      updateWhitelist((names) => names.push(...pieces));
      adderInput.focus();
    };

    const removeSelected = () => {
      if (!selected.size) return;
      const doomed = [...selected];
      selected.clear();
      updateWhitelist((names) => {
        for (const name of doomed) {
          const at = names.indexOf(name);
          if (at !== -1) names.splice(at, 1);
        }
      });
    };

    adderInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        commitAdd();
      }
    });
    toggle.addEventListener("change", () => {
      whitelistState.enabled = toggle.checked;
      for (const control of whitelistState.controls) control.sync();
    });
    whitelistState.controls.push({ sync });
    wrap.append(chips, adder);
    block.append(row, note, wrap);
    sync();
    return block;
  };

  // 「词库优化规则」只管词库页那个「提示词优化」，比另外四条长得多，所以单收一层
  // 折叠（默认收起）：以后想限制分类数量、改分类叫法、改输出格式都改这里。
  // 不挂孤儿标记 —— 它的默认值就够用，标个 * 反而让人以为配错了。
  const addCategoryRule = (list, ruleFold, prefix) => {
    const fold = element("details", "bpi-fold");
    const body = element("div", "bpi-fold-body");

    // 温度：单独给分类请求定一个温度。设置面板里不做浮层，全用原生控件
    const defaultTemperature = config[`${prefix}_temperature`];
    const savedTemperature = config[`${prefix}_category_temperature`];
    const tempRow = element("div", "bpi-switch-line");
    const tempLabel = element("label", "bpi-switch-row bpi-switch-accent");
    const tempToggle = element("input", "bpi-switch");
    tempToggle.type = "checkbox";
    tempToggle.checked = savedTemperature !== null && savedTemperature !== undefined;
    const tempTrack = element("span", "bpi-switch-track");
    tempTrack.appendChild(element("span", "bpi-switch-thumb"));
    tempLabel.append(tempToggle, tempTrack, element("span", "bpi-switch-text", "单独设置温度"));
    const tempInput = element("input", "bpi-mode");
    tempInput.type = "number";
    tempInput.min = "0";
    tempInput.max = "2";
    tempInput.step = "0.05";
    tempInput.style.cssText = "width:76px;flex:none";
    tempInput.value = String(savedTemperature ?? defaultTemperature);
    const tempNote = element("div", "bpi-config-note");
    tempRow.append(tempLabel, tempInput);
    const syncTemperature = () => {
      tempInput.hidden = !tempToggle.checked;
      setText(tempNote, tempToggle.checked
        ? "只对「提示词优化」生效，范围 0 到 2"
        : `使用助手默认温度（${defaultTemperature}）`);
    };
    tempToggle.addEventListener("change", syncTemperature);
    syncTemperature();

    const textarea = element("textarea");
    textarea.value = config[`${prefix}_category_rule`];
    // 保存时从这里读：勾了才带上温度，没勾就是 null（跟随助手默认）
    textarea.temperatureToggle = tempToggle;
    textarea.temperatureInput = tempInput;
    textarea.defaultTemperature = defaultTemperature;
    const prefetchRow = buildPrefetchRow();
    const prefetchNote = element("div", "bpi-config-note", "开着时会在后台先把后面几条问好，翻到那里不用等；关掉就是一条一条等。");
    // 白名单排在最前：先定能选哪些分类，再谈预取、温度与提示词
    body.append(buildWhitelistBlock(), prefetchRow, prefetchNote, tempRow, tempNote, textarea);
    // 给不熟这套流程的人看的：说清 AI 到底收到了什么，免得以为关掉白名单就没有清单
    const usageNote = element("div", "bpi-config-note");
    usageNote.style.whiteSpace = "pre-line";
    setText(usageNote, [
      "发给 AI 的是上面这段规则，再加上这条词条的英文、中文名和一份分类清单。",
      "白名单关着：清单取词库现有分类，AI 只当参考，找不到合适的可以新建。",
      "白名单打开：清单只用你列的那几个，还会额外要求 AI 不许新建分类。",
      "你在规则里手写的约束始终生效；AI 给出清单外的分类时弹窗会标红，存不存由你定。",
    ].join("\n"));
    body.appendChild(usageNote);
    fold.append(element("summary", "", "词库优化规则"), body);
    ruleFold.grid.appendChild(fold);
    list.push(fold);
    return textarea;
  };

  const rules = {
    openai_compatible: {
      translation: addRule(openaiOnly, "Translation Rule", config.openai_translation_rule, openaiRulesFold.grid),
      translateOptimize: addRule(openaiOnly, "Translate & Optimize", config.openai_translate_optimize_rule, openaiRulesFold.grid),
      optimization: addRule(openaiOnly, "Optimize Rule", config.openai_optimization_rule, openaiRulesFold.grid),
      natural: addRule(openaiOnly, "Natural Language", config.openai_natural_rule, openaiRulesFold.grid),
      category: addCategoryRule(openaiOnly, openaiRulesFold, "openai"),
    },
    ollama: {
      translation: addRule(ollamaOnly, "Translation Rule", config.ollama_translation_rule, ollamaRulesFold.grid),
      translateOptimize: addRule(ollamaOnly, "Translate & Optimize", config.ollama_translate_optimize_rule, ollamaRulesFold.grid),
      optimization: addRule(ollamaOnly, "Optimize Rule", config.ollama_optimization_rule, ollamaRulesFold.grid),
      natural: addRule(ollamaOnly, "Natural Language", config.ollama_natural_rule, ollamaRulesFold.grid),
      category: addCategoryRule(ollamaOnly, ollamaRulesFold, "ollama"),
    },
  };
  // —— AI 规则预设：标题行右侧一排（下拉 + 另存为 + 删除），一套规则一个文件 ——
  // 存在 data/rule_presets/<backend>/<名字>.json，可以直接拷给别人或手工编辑
  const RULE_FIELDS = [
    ["translation", "translation"],
    ["translate_optimize", "translateOptimize"],
    ["optimization", "optimization"],
    ["natural", "natural"],
    ["category", "category"],
  ];
  const readRuleSet = (ruleSet) => Object.fromEntries(
    RULE_FIELDS.map(([wire, key]) => [wire, String(ruleSet[key].value ?? "")]),
  );
  const writeRuleSet = (ruleSet, payload) => {
    for (const [wire, key] of RULE_FIELDS) {
      const next = payload?.[wire];
      if (typeof next !== "string") continue;
      // 旧预设文件里没有「词库优化规则」：空值不覆盖，保住用户当前写的那条
      if (!next && wire === "category") continue;
      ruleSet[key].value = next;
    }
  };
  // 没勾开关就是 null：后端按 null 处理成「跟随助手默认温度」
  const readCategoryTemperature = (textarea) => {
    if (!textarea.temperatureToggle.checked) return null;
    const value = String(textarea.temperatureInput.value ?? "").trim();
    // 勾了却把输入框清空：按助手默认温度存，别把开关悄悄关掉
    return value === "" ? textarea.defaultTemperature : value;
  };
  const rulePresetApi = async (url, options) => {
    const response = await bpiFetch(url, options);
    const payload = await response.json().catch(() => null);
    if (!response.ok || !payload?.success) throw new Error(payload?.error || `请求失败（HTTP ${response.status}）`);
    return payload.data;
  };
  const buildRulePresetBar = (head, backend, ruleSet) => {
    const bar = element("span", "bpi-rule-presets");
    const select = element("select", "bpi-select bpi-rule-preset-select");
    let presets = [];
    const fill = () => {
      select.replaceChildren();
      const placeholder = element("option", "", presets.length ? "选择一套规则" : "还没有预设");
      placeholder.value = "";
      select.appendChild(placeholder);
      for (const preset of presets) {
        const option = element("option", "", preset.name);
        option.value = preset.name;
        select.appendChild(option);
      }
      select.value = "";
    };
    const refresh = async () => {
      try {
        presets = await rulePresetApi(`/bpi/rule-presets?backend=${encodeURIComponent(backend)}`);
        fill();
        markOrphans();
      } catch (failure) {
        setText(error, failure.message);
        error.dataset.kind = "error";
      }
    };
    select.addEventListener("change", () => {
      const preset = presets.find((item) => item.name === select.value);
      if (!preset) return;
      writeRuleSet(ruleSet, preset.rules);
      markOrphans();
      setText(error, `已载入规则「${preset.name}」，记得点下面的保存`);
      error.dataset.kind = "ok";
    });
    const saveButton = button("另存为", async () => {
      const name = window.prompt("这套规则叫什么名字？（同名会覆盖）", "");
      if (!name?.trim()) return;
      try {
        const saved = await rulePresetApi("/bpi/rule-presets", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ backend, name: name.trim(), rules: readRuleSet(ruleSet) }),
        });
        setText(error, `已保存规则「${saved.name}」`);
        error.dataset.kind = "ok";
        await refresh();
        select.value = saved.name;
      } catch (failure) {
        setText(error, failure.message);
        error.dataset.kind = "error";
      }
    }, "bpi-mini");
    const deleteButton = button("删除", async () => {
      const name = select.value;
      if (!name) return;
      if (!window.confirm(`删除规则「${name}」？`)) return;
      try {
        await rulePresetApi(`/bpi/rule-presets/${encodeURIComponent(name)}?backend=${encodeURIComponent(backend)}`, { method: "DELETE" });
        setText(error, `已删除「${name}」`);
        error.dataset.kind = "ok";
        await refresh();
      } catch (failure) {
        setText(error, failure.message);
        error.dataset.kind = "error";
      }
    }, "bpi-mini bpi-danger");
    // 恢复默认是破坏性操作，要点三次：确认？→ 红色「恢复默认」→ 真正执行
    let resetStage = 0;
    let resetTimer = null;
    const resetIdle = () => {
      resetStage = 0;
      clearTimeout(resetTimer);
      resetTimer = null;
      setText(resetButton, "恢复默认");
      resetButton.classList.remove("bpi-danger");
    };
    const armResetIdle = () => {
      clearTimeout(resetTimer);
      resetTimer = setTimeout(resetIdle, 4000);
    };
    const resetButton = button("恢复默认", () => {
      if (resetStage === 0) {
        resetStage = 1;
        setText(resetButton, "确认？");
        armResetIdle();
        return;
      }
      if (resetStage === 1) {
        resetStage = 2;
        setText(resetButton, "恢复默认");
        resetButton.classList.add("bpi-danger");
        armResetIdle();
        return;
      }
      const prefix = backend === "ollama" ? "ollama" : "openai";
      ruleSet.translation.value = config[`default_${prefix}_translation_rule`];
      ruleSet.translateOptimize.value = config[`default_${prefix}_translate_optimize_rule`];
      ruleSet.optimization.value = config[`default_${prefix}_optimization_rule`];
      ruleSet.natural.value = config[`default_${prefix}_natural_rule`];
      ruleSet.category.value = config[`default_${prefix}_category_rule`];
      markOrphans();
      setText(error, "编辑器已恢复内置默认，记得点下面的保存");
      error.dataset.kind = "ok";
      resetIdle();
    }, "bpi-mini");
    // 和「内置默认 + 所有预设」比对：哪条规则对不上任何一个，就在它左下角标一个圈 *
    const normalizeRule = (value) => String(value ?? "").replace(/\r\n/g, "\n").replace(/[ \t]+/g, " ").trim();
    const markOrphans = () => {
      const prefix = backend === "ollama" ? "ollama" : "openai";
      const defaults = {
        translation: config[`default_${prefix}_translation_rule`],
        translate_optimize: config[`default_${prefix}_translate_optimize_rule`],
        optimization: config[`default_${prefix}_optimization_rule`],
        natural: config[`default_${prefix}_natural_rule`],
        category: config[`default_${prefix}_category_rule`],
      };
      const known = [defaults, ...presets.map((preset) => preset.rules)];
      let orphanCount = 0;
      for (const [wire, key] of RULE_FIELDS) {
        const badge = ruleSet[key].orphanBadge;
        // 没挂标记的规则（词库优化规则）不参与这轮比对，免得状态栏一直报「不属于预设」
        if (!badge) continue;
        const current = normalizeRule(ruleSet[key].value);
        const found = known.some((set) => normalizeRule(set?.[wire]) === current);
        badge.classList.toggle("bpi-rule-orphan-on", !found);
        if (!found) orphanCount += 1;
      }
      return orphanCount;
    };
    bar.append(select, saveButton, resetButton, deleteButton);
    head.appendChild(bar);
    refresh();
    return { refresh, markOrphans };
  };
  const openaiRulesBar = buildRulePresetBar(openaiRulesFold.toolbar, "openai", rules.openai_compatible);
  const ollamaRulesBar = buildRulePresetBar(ollamaRulesFold.toolbar, "ollama", rules.ollama);

  form.appendChild(error);

  const applyServiceVisibility = () => {
    const value = service.value;
    // 只有翻译服务本身就是 AI 时才展开 AI 整段；选词库 / 百度时一段都不显示
    for (const node of baiduOnly) node.hidden = value !== "baidu";
    for (const node of aiOnly) node.hidden = !AI_SERVICES.has(value);
    for (const node of openaiOnly) node.hidden = value !== "openai_compatible";
    for (const node of ollamaOnly) node.hidden = value !== "ollama";
    // 翻译服务本身就是 AI 时，下面那个「AI 后端」下拉不起作用（后端即翻译服务），隐藏掉，
    // 免得让人以为还要再选一次
    if (AI_SERVICES.has(value)) {
      aiProviderLabel.hidden = true;
      aiProvider.hidden = true;
    }
  };
  service.addEventListener("change", applyServiceVisibility);
  aiProvider.addEventListener("change", applyServiceVisibility);
  applyServiceVisibility();

  host.appendChild(form);
  host.appendChild(element("div", "bpi-config-note", "Settings are stored in the ComfyUI user directory. AI key and Baidu secret are retained independently; switching service never clears either. AI key is only cleared when AI backend/URL changes or on a different machine. Neither is written to workflows or returned to the browser."));
  const actions = element("div", "bpi-form-actions");
  // 只恢复当前所选后端那套规则，另一套不动
  const testButton = button("Save & Test Connection", async () => {
    testButton.disabled = true;
    setText(error, "Testing...");
    error.dataset.kind = "busy";
    try {
      config = await saveAssistantConfig(payload());
      const result = await testAssistantConnection();
      // 保存这一下才重新判断哪些规则不在任何预设里（打字时不闪）
      const orphans = openaiRulesBar.markOrphans() + ollamaRulesBar.markOrphans();
      setText(error, orphans
        ? `Connection OK: “${result.message}”；有 ${orphans} 条规则不属于任何预设，记得另存为预设`
        : `Connection OK: “${result.message}”`);
      error.dataset.kind = "ok";
    } catch (testError) {
      setText(error, testError.message);
      error.dataset.kind = "error";
    } finally {
      testButton.disabled = false;
    }
  });
  const saveButton = button("Save Settings", async () => {
    saveButton.disabled = true;
    try {
      config = await saveAssistantConfig(payload());
      setText(error, "Assistant settings saved");
      error.dataset.kind = "ok";
    } catch (saveError) {
      setText(error, saveError.message);
      error.dataset.kind = "error";
    } finally {
      saveButton.disabled = false;
    }
  }, "bpi-primary");
  actions.append(testButton, saveButton);
  host.appendChild(actions);
  // 两套 AI 配置和两套规则都提交（后端对没给的字段才保留原值，这里给全最省心）；
  // 外观 / 语言已在「设置」面板里独立成项（appearanceControl），这里既不提交也不应用
  const payload = () => ({
    translate_service: service.value,
    ai_provider: currentBackend(),
    openai_base_url: openaiBaseUrl.value.trim(),
    openai_model: openaiModel.value.trim(),
    openai_api_key: openaiApiKey.value.trim(),
    clear_openai_api_key: clearApiKey.checked,
    openai_temperature: openaiTemperature.value,
    openai_timeout_seconds: openaiTimeout.value,
    ollama_base_url: ollamaBaseUrl.value.trim(),
    ollama_model: ollamaModel.value.trim(),
    ollama_temperature: ollamaTemperature.value,
    ollama_timeout_seconds: ollamaTimeout.value,
    baidu_appid: baiduAppId.value.trim(),
    baidu_secret_key: baiduSecretKey.value.trim(),
    clear_baidu_secret_key: clearBaiduSecretKey.checked,
    baidu_qps: baiduQps.value.trim(),
    openai_translation_rule: rules.openai_compatible.translation.value,
    openai_translate_optimize_rule: rules.openai_compatible.translateOptimize.value,
    openai_optimization_rule: rules.openai_compatible.optimization.value,
    openai_natural_rule: rules.openai_compatible.natural.value,
    openai_category_rule: rules.openai_compatible.category.value,
    openai_category_temperature: readCategoryTemperature(rules.openai_compatible.category),
    ollama_translation_rule: rules.ollama.translation.value,
    ollama_translate_optimize_rule: rules.ollama.translateOptimize.value,
    ollama_optimization_rule: rules.ollama.optimization.value,
    ollama_natural_rule: rules.ollama.natural.value,
    ollama_category_rule: rules.ollama.category.value,
    ollama_category_temperature: readCategoryTemperature(rules.ollama.category),
    // 白名单是全局的，不带后端前缀
    category_whitelist_enabled: whitelistState.enabled,
    category_whitelist: [...whitelistState.names],
    category_prefetch_enabled: prefetchState.enabled,
    category_prefetch_count: clampPrefetch(prefetchState.count),
  });
}

function setSection(section) {
  if (!SECTIONS.some(([id]) => id === section)) return;
  manager.section = section;
  for (const [id] of SECTIONS) {
    refs.tabs?.querySelector(`[data-section="${id}"]`)?.classList.toggle("bpm-tab-active", id === section);
    refs.sections?.querySelector(`.bpm-section[data-section="${id}"]`)?.toggleAttribute("hidden", id !== section);
  }
  if (section === "tag-manager") rebuildTagManagerSection();
  if (section === "favorites" && !manager.favoritesLoaded) {
    manager.favoritesLoaded = true;
    refs.sections.appendChild(buildFavoritesSection());
    refs.libraryView?.refresh();
  }
}

// ---------------------------------------------------------------------------
// 收藏：提示词 + 可选配图，落在 ComfyUI 用户目录
// ---------------------------------------------------------------------------

function targetInspectorNode() {
  const nodes = inspectorNodes();
  return nodes.find((node) => node.id === manager.tagManagerNodeId)
    ?? nodes.find((node) => node.selected)
    ?? nodes[0]
    ?? null;
}

function confirmDialog(title, message, confirmLabel = "OK") {
  return new Promise((resolve) => {
    const shade = element("div", "bpi-modal-shade");
    const modal = element("div", "bpi-modal");
    const actions = element("div", "bpi-modal-actions");
    const close = (value) => {
      shade.remove();
      resolve(value);
    };
    actions.append(button("Cancel", () => close(false)), button(confirmLabel, () => close(true), "bpi-primary"));
    modal.append(element("h3", "", title), element("div", "bpi-preview-text", message), actions);
    shade.appendChild(modal);
    document.body.appendChild(shade);
    shade.addEventListener("mousedown", (event) => {
      if (event.target === shade) close(false);
    });
    modal.addEventListener("mousedown", (event) => event.stopPropagation());
  });
}

async function pickInspectorNode() {
  const nodes = inspectorNodes();
  if (!nodes.length) {
    setStatus("No inspector node on canvas", "error");
    return null;
  }
  if (nodes.length === 1) return nodes[0];
  return new Promise((resolve) => {
    const shade = element("div", "bpi-modal-shade");
    const modal = element("div", "bpi-modal");
    const list = element("div", "bpi-pack-list");
    for (const node of nodes) {
      list.appendChild(button(tagNodeLabel(node), () => {
        shade.remove();
        resolve(node);
      }));
    }
    const actions = element("div", "bpi-modal-actions");
    actions.append(button("Cancel", () => {
      shade.remove();
      resolve(null);
    }));
    modal.append(element("h3", "", "Select a node to save"), list, actions);
    shade.appendChild(modal);
    document.body.appendChild(shade);
    shade.addEventListener("mousedown", (event) => {
      if (event.target === shade) {
        shade.remove();
        resolve(null);
      }
    });
    modal.addEventListener("mousedown", (event) => event.stopPropagation());
  });
}

async function loadFavoriteIntoNode(item) {
  const target = targetInspectorNode();
  if (!target) {
    setStatus("No inspector node on canvas", "error");
    return;
  }
  const confirmed = await confirmDialog(
    "Load",
    `This will overwrite node #${target.id} prompt. This cannot be undone.`,
  );
  if (!confirmed) return;
  target._bilingualPromptInspector?.setText?.(item.text ?? "");
  setStatus(`Loaded to node #${target.id}`, "ok");
}

// 保存当前节点的提示词到收藏库：和节点上的「收藏」按钮等价，只是入口在侧边栏
async function saveCurrentPromptToLibrary() {
  const node = await pickInspectorNode();
  if (!node) return;
  const text = String(node.widgets?.find((widget) => widget.name === "text")?.value ?? "");
  if (!text.trim()) {
    setStatus("这个节点的提示词是空的", "error");
    return;
  }
  openLibraryItemDialog({ presetKind: "prompt", presetText: text }, () => setStatus("已保存", "ok"));
}

function buildFavoritesSection() {
  const section = element("div", "bpm-section");
  section.dataset.section = "favorites";
  const toolbar = element("div", "bpm-toolbar");
  refs.favoritesSearch = element("input", "bpi-search");
  refs.favoritesSearch.type = "search";
  setPlaceholder(refs.favoritesSearch, "Search by name or content");
  refs.favoritesSearch.addEventListener("input", () => {
    refs.libraryView?.setQuery(refs.favoritesSearch.value);
  });
  refs.favoritesList = element("div", "bpm-rows bpi-lib-list");
  refs.libraryView = createLibraryView({
    mount: refs.favoritesList,
    onLoad: (item) => loadFavoriteIntoNode(item),
    onToast: (message, kind) => setStatus(message, kind ?? ""),
    confirmDelete: (item) => confirmDialog("删除", `删除“${item.name ?? "未命名"}”？参考图会一起删掉。`),
  });
  toolbar.append(
    refs.favoritesSearch,
    button("新建", () => refs.libraryView.openCreate(), "bpi-primary"),
    button("保存", () => saveCurrentPromptToLibrary()),
  );
  section.append(toolbar, refs.favoritesList);
  return section;
}
function renderAll() {
  renderRows();
  renderPacks();
}

function scheduleLargeSearch(query) {
  clearTimeout(manager.largeTimer);
  if (!query || !manager.data.large_dictionary?.available || !manager.data.large_dictionary?.enabled) {
    manager.largeGeneration += 1;
    manager.largeQuery = "";
    manager.largeMatches = [];
    manager.largeLoading = false;
    renderRows();
    return;
  }
  if (query === manager.largeQuery) return;
  manager.largeQuery = query;
  manager.largeMatches = [];
  manager.largeLoading = true;
  const generation = ++manager.largeGeneration;
  manager.largeTimer = setTimeout(async () => {
    try {
      const page = await searchLargeDictionary(query, 100);
      if (generation !== manager.largeGeneration || refs.search?.value.trim() !== query) return;
      manager.largeMatches = page.items ?? [];
    } catch (error) {
      if (generation === manager.largeGeneration) setStatus(error.message, "error");
    } finally {
      if (generation === manager.largeGeneration) {
        manager.largeLoading = false;
        renderRows();
      }
    }
  }, 260);
}

function inspectorNodes() {
  return (app.graph?._nodes ?? []).filter((node) => node._bilingualPromptInspector?.detailsBody);
}

// 用户在画布上双击节点顶部改名后，列表里显示他自己起的名字；
// 名字后面保留节点号，免得两个节点改成同一个名字时认不出来。
function customNodeTitle(node) {
  const current = String(node.title ?? "").trim();
  // defaultNodeTitle 是节点创建时记下的出厂标题；拿不到就退回节点类型的默认标题，
  // 两者都拿不到时不做判断，免得把出厂标题当成用户改过的名字。
  const factory = String(node._bilingualPromptInspector?.defaultNodeTitle ?? node.constructor?.title ?? "").trim();
  if (!current || !factory || current === factory) return null;
  return current;
}

function tagNodeLabel(node) {
  const text = String(node.widgets?.find((widget) => widget.name === "text")?.value ?? "").trim();
  const custom = customNodeTitle(node);
  if (custom) return `${custom} · ${t(`Node #${node.id}`)}`;
  return `${t(`Node #${node.id}`)}: ${text ? text.slice(0, 30) : t("(empty prompt)")}`;
}

function buildTagManagerSection() {
  const section = element("div", "bpm-section");
  section.dataset.section = "tag-manager";
  section.hidden = true;
  const toolbar = element("div", "bpm-toolbar");
  const select = element("select", "bpi-mode");
  select.style.minWidth = "220px";
  const refresh = button("Refresh node list", () => rebuildTagManagerSection());
  toolbar.append(element("span", "", "Inspector node:"), select, refresh,
    element("span", "bpi-config-note", "Tag translation, dictionary search and per-tag operations edit the selected node below."));
  select.addEventListener("change", () => {
    // ComfyUI 前端 1.16+ 的 node.id 是字符串（见 litegraph 的 toNodeId），
    // 用 Number() 会变成数字，导致下面 find 的严格比较永远失败、退回第一个节点。
    manager.tagManagerNodeId = String(select.value);
    rebuildTagManagerSection();
  });
  refs.tagManagerSelect = select;
  refs.tagManagerHost = element("div", "bpm-tagmanager-host");
  section.append(toolbar, refs.tagManagerHost);
  return section;
}

function rebuildTagManagerSection() {
  const select = refs.tagManagerSelect;
  const host = refs.tagManagerHost;
  if (!select || !host) return;
  const nodes = inspectorNodes();
  const previous = manager.tagManagerNodeId;
  host.replaceChildren();
  select.replaceChildren();
  if (!nodes.length) {
    select.disabled = true;
    const option = element("option", "", "No inspector node on canvas");
    option.value = "";
    select.appendChild(option);
    host.appendChild(element("div", "bpi-empty", "Add or select a BilingualPromptInspector node to see its tag manager here."));
    manager.tagManagerNodeId = null;
    return;
  }
  select.disabled = false;
  for (const node of nodes) {
    const option = element("option", "", tagNodeLabel(node));
    option.value = String(node.id);
    select.appendChild(option);
  }
  // 没有指定节点时优先落在画布上当前选中的那个，而不是永远第一个
  const target = nodes.find((node) => node.id === previous) ?? nodes.find((node) => node.selected) ?? nodes[0];
  select.value = String(target.id);
  manager.tagManagerNodeId = target.id;
  host.appendChild(target._bilingualPromptInspector.detailsBody);
  // detailsBody 的内容靠节点自身的 render 填充；换宿主后补一次同步渲染，
  // 否则刚挂进来时明细表可能是空的。
  target._bilingualPromptInspector.refreshAfterConfigure?.();
}

// 画布上点节点 → 「标签管理」跟着切过去。
// 只认真正的检查器节点：点编码器、采样器之类的不动，免得切走了还得手动选回来。
function followSelectedNode(node) {
  if (!followSelectionEnabled()) return;
  if (!node?._bilingualPromptInspector?.detailsBody) return;
  const id = String(node.id ?? "");
  if (!id || manager.tagManagerNodeId === id) return;
  manager.tagManagerNodeId = id;
  // 面板没打开、或停在别的分页时只记下节点号，等切到「标签管理」时按它渲染
  if (manager.section === "tag-manager" && refs.tagManagerHost?.isConnected) rebuildTagManagerSection();
}

// canvas.onNodeSelected 只有一个位置，接管前先把原来的接回去（别的扩展也可能挂在上面）。
// 前端自己只读不改这个回调，所以在 setup 里装一次就够。
function installFollowSelection() {
  const canvas = app.canvas;
  if (!canvas || canvas.bpiFollowSelection) return;
  const previous = canvas.onNodeSelected;
  canvas.onNodeSelected = function (node, ...rest) {
    try {
      previous?.apply(this, [node, ...rest]);
    } finally {
      followSelectedNode(node);
    }
  };
  canvas.bpiFollowSelection = true;
}

function build() {
  root = element("div", "bpm-panel");
  const head = element("div", "bpm-head");
  refs.status = element("span", "bpi-status");
  head.append(element("strong", "", "Bilingual Prompt Manager"), refs.status);
  refs.tabs = element("div", "bpm-tabs");
  for (const [id, label] of SECTIONS) {
    const tab = button(label, () => setSection(id), `bpm-tab${id === manager.section ? " bpm-tab-active" : ""}`);
    tab.dataset.section = id;
    refs.tabs.appendChild(tab);
  }
  refs.sections = element("div", "bpm-sections");
  refs.sections.style.cssText = "flex:1;min-height:0;display:flex;flex-direction:column";
  refs.tagManagerSection = buildTagManagerSection();
  refs.sections.appendChild(refs.tagManagerSection);
  refs.sections.appendChild(buildTagsSection());
  refs.sections.appendChild(buildPacksSection());
  // 撤销键没写在任何提示里，这里在分区上方给一行小字：
  // Ctrl+Z 归画布，插件自己的撤销是 Shift+Alt+Z。这行直接写中文：
  // 侧边栏面板的标题/提示不进 i18n 译表，写英文就会一路显示英文
  const undoHint = element("div", "bpi-config-note", `插件撤销：${undoComboLabel()}+Z（重做：${undoComboLabel()}+Y）`);
  undoHint.id = "bpi-undo-hint";
  undoHint.style.cssText = "padding:0 10px 6px";
  root.append(head, refs.tabs, undoHint, refs.sections);
  root.addEventListener("mousedown", (event) => event.stopPropagation());
  root.addEventListener("wheel", (event) => event.stopPropagation(), { passive: true });
  // 面板每次都重建，收藏分页也要跟着重新懒加载
  manager.favoritesLoaded = false;
}

function buildTagsSection() {
  const section = element("div", "bpm-section");
  section.dataset.section = "tags";
  const toolbar = element("div", "bpm-toolbar");
  refs.search = element("input", "bpi-search");
  refs.search.type = "search";
  setPlaceholder(refs.search, "Search English, Chinese, aliases or category");
  refs.source = element("select", "bpi-mode");
  refs.category = element("select", "bpi-mode");
  toolbar.append(refs.search, refs.source, refs.category);
  refs.summary = element("div", "bpm-summary");
  refs.rows = element("div", "bpm-rows");
  const footer = element("div", "bpm-footer");
  const left = element("div", "bpi-toolbar-group");
  const right = element("div", "bpi-toolbar-group");
  const importInput = element("input");
  importInput.type = "file";
  importInput.accept = ".json,application/json";
  importInput.style.display = "none";
  importInput.addEventListener("change", async () => {
    const file = importInput.files?.[0];
    importInput.value = "";
    if (!file) return;
    try {
      openImportPreview(JSON.parse(await file.text()));
    } catch (error) {
      setStatus(error.message, "error");
    }
  });
  left.append(
    button("New Tag", () => openTagDialog({}, refresh), "bpi-primary"),
    // 「确认已选」处理的是待入库的机器翻译，那些行自己有「Confirm」小按钮，
    // 这个批量入口没人用，位置让给「提示词优化」
    button("提示词优化", () => startCategoryOptimize()),
    button("Bulk Category/Models", async () => {
      const rows = managerRows().filter((row) => row.kind === "personal" && manager.selected.has(`personal:${row.key}`));
      if (!rows.length) { setStatus("Bulk edit applies only to checked personal entries", "error"); return; }
      const category = window.prompt("New category (empty = no change):", rows[0].tag.category ?? "");
      if (category === null) return;
      const models = window.prompt("Applicable models, comma-separated (empty = no change):", (rows[0].tag.models ?? []).join(", "));
      if (models === null) return;
      const updates = {};
      if (category.trim()) updates.category = category.trim();
      if (models.trim()) updates.models = models;
      if (!Object.keys(updates).length) return;
      try {
        const result = await bulkUpdateTags(rows.map((row) => row.tag.english), updates);
        await refresh();
        setStatus(`Updated ${result.updated} entries; personal dictionary backed up`, "ok");
      } catch (error) { setStatus(error.message, "error"); }
    }),
    button("Import", () => importInput.click()),
    button("Export", async () => {
      try {
        const payload = await exportPersonalDictionary();
        downloadJson(payload, `bpi-user-tags-${new Date().toISOString().slice(0, 10)}.json`);
        setStatus(`Exported ${payload.tags?.length ?? 0} personal tags`, "ok");
      } catch (error) { setStatus(error.message, "error"); }
    }),
  );
  right.append(button("Refresh", () => refresh()));
  footer.append(left, right);
  refs.search.addEventListener("input", () => {
    renderRows();
    scheduleLargeSearch(refs.search.value.trim());
  });
  // 用户选了才写回状态：state 是唯一真相源，下拉重建不会把选择弄丢
  refs.source.addEventListener("change", () => {
    manager.sourceFilter = refs.source.value || "all";
    renderRows();
  });
  refs.category.addEventListener("change", () => {
    manager.categoryFilter = refs.category.value || "all";
    renderRows();
  });
  section.append(toolbar, refs.summary, refs.rows, footer, importInput);
  return section;
}

function buildPacksSection() {
  const section = element("div", "bpm-section");
  section.dataset.section = "packs";
  section.hidden = true;
  const toolbar = element("div", "bpm-toolbar");
  const communityInput = element("input");
  communityInput.type = "file";
  communityInput.accept = ".json,application/json";
  communityInput.style.display = "none";
  communityInput.addEventListener("change", async () => {
    const file = communityInput.files?.[0];
    communityInput.value = "";
    if (!file) return;
    try {
      openCommunityPackPreview(JSON.parse(await file.text()), file.name);
    } catch (error) {
      setStatus(`Community pack read failed: “${error.message}”`, "error");
    }
  });
  toolbar.append(
    button("Import Community Pack", () => communityInput.click(), "bpi-primary"),
    button("Refresh", () => refresh()),
  );
  refs.packList = element("div", "bpi-pack-list");
  section.append(toolbar, refs.packList, communityInput);
  return section;
}

function renderTab(container) {
  if (!root) build();
  container.replaceChildren(root);
  setSection(manager.section);
  if (!manager.loaded) {
    manager.loaded = true;
    refresh(false);
  } else {
    renderAll();
  }
}

function destroyTab() {
  clearTimeout(manager.largeTimer);
  manager.largeGeneration += 1;
  refs.tagManagerHost?.replaceChildren?.();
}

// 系统开了「减少动态效果」：第一次进 ComfyUI 时把这几套「纯装饰」动画关掉，只做一次。
// 右上角弹窗和右下角提示条不动 —— 它们的入场在 CSS 的 reduced-motion 媒体查询里已经
// 压成瞬时了，等于没有动画；关掉开关反而会连操作回执一起消失。
function applyReducedMotionDefaults() {
  if (typeof window.matchMedia !== "function") return;
  if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  try {
    if (window.localStorage.getItem(REDUCED_MOTION_KEY) === "1") return;
    window.localStorage.setItem(REDUCED_MOTION_KEY, "1");
  } catch (error) {
    return;
  }
  const dragNode = dragPreviewNodeEnabled();
  const dragTable = dragPreviewTableEnabled();
  const deleteAnim = deleteAnimNodeEnabled();
  setDragPreviewNodeEnabled(false);
  setDragPreviewTableEnabled(false);
  setDeleteAnimNodeEnabled(false);
  if ((dragNode || dragTable || deleteAnim) && document.body) {
    notify("检测到系统开启了「减少动态效果」，拖动预览和增删动画已经关掉；需要的话可以在「设置 → 通用」里重新打开。", "notice", { hold: 9000 });
  }
}
applyReducedMotionDefaults();
injectBpiStyles();
installBpiWheelGuard();
// 启动时把后端保存的外观 / 语言设置拉下来；语言还会顺带整树重刷一次已渲染的面板
getAssistantConfig()
  .then((cfg) => {
    applyBpiAppearance(cfg.appearance);
    setLanguageMode(cfg.language);
  })
  .catch(() => {});

app.registerExtension({
  name: "ComfyUI.BilingualPromptInspector.ManagerPanel",
  // 助手设置整体挂在 ComfyUI 的「设置」面板里：项名和分类由前端原生渲染，
  // 不走插件的 t()，直接写中文；控件本体是 assistantSettingsControl() 返回的那块 DOM。
  settings: [
    {
      id: "BilingualPromptInspector.Notice",
      name: "说明",
      type: noticeControl,
      defaultValue: "",
      category: ["双语提示词检查器", "说明"],
    },
    {
      id: "BilingualPromptInspector.Appearance",
      name: "通用",
      type: appearanceControl,
      defaultValue: "",
      category: ["双语提示词检查器", "通用"],
    },
    {
      id: "BilingualPromptInspector.AssistantSettings",
      name: "助手设置",
      type: assistantSettingsControl,
      defaultValue: "",
      category: ["双语提示词检查器", "助手设置"],
    },
  ],
  async setup() {
    installFollowSelection();
    if (!app.extensionManager?.registerSidebarTab) {
      console.warn("[BilingualPromptInspector] Current frontend does not support sidebar; panel unavailable");
      return;
    }
    app.extensionManager.registerSidebarTab({
      id: MANAGER_TAB_ID,
      icon: "pi pi-language",
      // 侧边栏标签显示的就是插件名，直接写中文：注册发生在启动时，
      // 语言设置要等后端配置返回才落地，走 t() 会先渲染成英文且不会再刷新。
      title: "提示词翻译与管理",
      tooltip: "提示词翻译与管理：标签管理、词库、词包与收藏",
      type: "custom",
      render: renderTab,
      destroy: destroyTab,
    });
    window.addEventListener(MANAGER_OPEN_EVENT, (event) => {
      if (event.detail?.section === "tag-manager" && event.detail?.nodeId != null) {
        manager.tagManagerNodeId = event.detail.nodeId;
      }
      setSection(event.detail?.section ?? "tags");
    });
  },
});

panelSyncHub.subscribe((kind, source) => {
  if (source === manager.syncSource) return;
  if (kind === "dictionary") {
    refresh(false);
  } else if (kind === "preferences") {
    manager.preferences = loadPreferences();
    renderRows();
  } else if (kind === "machine") {
    renderRows();
  }
});
