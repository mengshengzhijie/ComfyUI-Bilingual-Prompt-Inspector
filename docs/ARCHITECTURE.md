# 架构说明

本文面向后续维护者，记录 ComfyUI 双语提示词检查器当前公开源码的真实结构。使用方法以根目录 `README.md` 为准；版本演进以 `DEVELOPMENT_HISTORY.md` 为准。

## 目录结构

只列需要知道的层级。`data/` 里的文件随使用生成，不在这里逐个展开。

| 路径 | 作用 |
|---|---|
| `__init__.py` | 插件入口。注册节点、声明前端资源目录为 `js/`，并引入 `server.py` 完成本地接口注册 |
| `nodes.py` | 两个节点的定义与执行逻辑（双语提示词检查器、重复检查器） |
| `server.py` | 本地 HTTP 接口层：词库、收藏、助手翻译、规则预设、问候与提醒 |
| `core/` | 公共模块。`paths.py` 提供 `PLUGIN_ROOT` 与 `DATA_DIR`，全部数据路径由此获取；`text.py` 为去重与解析的纯函数 |
| `stores/` | 持久化层。每个文件对应一类数据的读写：`assistant_store.py`（助手配置）、`dictionary_store.py`（词库）、`library_store.py`（收藏）、`saved_prompt_store.py`、`greeting_store.py`、`rule_preset_store.py`、`token_color_store.py` |
| `js/` | 前端代码，共 25 个 ES 模块。主要文件：`bilingual_prompt.js`（节点主逻辑）、`bpi_shared.js`（公共样式与工具）、`bpi_library.js`（收藏库）、`bpi_greeting.js`（右上角问候卡）、`manager_panel.js`（设置面板） |
| `data/` | 运行时数据：词库、收藏、规则预设、问候配置、用户标签；`greeting_defaults.json` 为唯一纳入仓库的默认文案 |
| `assets/` | 静态资源：`icon.png`、`banner.png`、`demo-*.gif` |
| `locales/` | 语言包，目前仅含 `zh` |
| `tests/` | 测试用例：`test_*.mjs`（前端模块）与 `test_*.py`（store 逻辑），统一由 `tools/main_test.py` 执行 |
| `tools/` | 开发脚本：`bump_version.py`（版本号更新）、`main_test.py`（全量测试）、`build_large_dictionary.py`（大型词库生成） |
| `docs/` | 文档：架构、设计决策、已知问题、维护说明 |
| `release_docs/` | 面向发布的中文说明与安装手册 |

新增 store 应置于 `stores/` 目录，并通过 `from ..core.paths import DATA_DIR` 获取数据目录，不再各自计算 `Path(__file__)`。

## 1. 核心目标与不可破坏约束

本扩展的首要目标不是“替用户改写提示词”，而是在不破坏原始英文输出的前提下提供检查、翻译、整理和词库管理能力。

必须长期保持以下约束：

1. Python 节点 `BilingualPromptInspector` 是无损 `STRING -> STRING` 透传节点。
2. 工作流实际输出只取自原生 `text` 控件；中文解释、诊断、收藏和临时翻译不能进入模型条件。
3. 翻译、优化和排序结果必须先预览或暂存，由用户主动确认后才能覆盖英文输出。
4. 个人 API Key、个人词库、运行时安装身份和可选大型数据库不能进入公开源码或发布包。
5. 内置与大型词库保持只读；用户修改它们时创建个人覆盖。
6. 自动识别只提供启发式判断，不能假装拥有绝对语义正确性；始终保留手动模式。

## 2. 组件职责

### Python 节点层

- `nodes.py`
  - 定义唯一工作流节点 `BilingualPromptInspector`。
  - 输入为多行动态提示词 `text`，以及可选的 `prompt`（上游文本，`forceInput`）；输出始终为单一字符串。
  - 没有上游时协程立即返回，行为与旧版完全一致；有上游时把文本交给前端并挂起等待确认（见第 3 节）。
  - 不执行翻译、解析、词库搜索或网络请求。
- `__init__.py`
  - 注册节点映射、显示名称和 `WEB_DIRECTORY`。
  - 导入 `server.py`，使本地 `/bpi/*` 路由随扩展启动注册。

### 后端服务层

- `server.py`
  - 注册助手、个人词库、词库包和大型词库的本地接口。
  - 执行同源检查、临时会话令牌校验、请求体限制、助手频率限制和并发限制。
  - 只在用户主动调用时访问配置的百度翻译或 AI（OpenAI 兼容 / Ollama）服务；"翻译并优化"与"优化"恒走 AI，翻译/解释按 `translate_service` 选择。
  - `UpstreamGate` 负责上游输入的挂起：按节点 id 保存一个 future，只能被 `/bpi/upstream/{ack,resume,cancel}` 唤醒。等待循环每 0.5 秒检查一次 ComfyUI 中断，无人接管时到点自动透传。唤醒一律走 `loop.call_soon_threadsafe`——future 属于执行线程的 loop，而路由跑在主线程。
- `assistant_store.py`
  - 保存翻译服务类型（schema v4：`translate_service` = dictionary / baidu / openai_compatible / ollama；后两个同时是 AI 后端，选前两个时由 `ai_provider` 决定优化走哪一套）、两套 AI 配置（OpenAI 兼容 / Ollama 各一套地址、模型、温度、超时与四条规则）、百度 APP ID 与密钥，以及独立留存的 AI Key 与百度密钥。
  - 四条规则是翻译 / 翻译并优化 / 优化 / 自然语言。前三条产出 Anima 标签流，走 `sanitize_anima_prompt`（句点收成逗号、标点只放行白名单）；自然语言那条产出完整英文句子，走 `sanitize_natural_prompt`，两者不能混用。
  - 读到旧值 `translate_service = "ai"` 时按当时的 `ai_provider` 拆成 `openai_compatible` / `ollama` 并回写。
  - AI Key 与百度密钥互不干扰：切换翻译服务或 AI 后端不清任一密钥；AI Key 只在地址变更或换机器时清，百度密钥只在显式清除时清。
  - 旧 v2 配置（单一 `provider`）自动迁移至 v3，密钥与绑定原样搬入 `ai_*` 槽。
  - API Key 不通过读取接口返回前端；公开配置只返回 `ai_api_key_configured` 与 `baidu_secret_key_configured` 布尔值。
  - 负责翻译方向判断、纯词库翻译和 Anima 输出标点清理。
- `saved_prompt_store.py`
  - 收藏提示词的读写：`user/bilingual-prompt-inspector/saved_prompts/index.json` 存元数据，配图按 id 存成独立文件（不塞 base64）。
  - 写入走临时文件 + `os.replace` 原子替换；图片按文件头（PNG/JPG/WebP 魔数）判定类型，不信任扩展名。
  - `create_prompt` 的时间戳在同一秒内连续保存时自动顺延，保证「新的在前」稳定可预期；导入时保留包里的 `created_at`，认不出（字符串等）才回退到当前时间。
  - 导入按「名称 + 正文」判重，跳过空条目与非对象条目；图片总量与单图大小各自设上限。
- `dictionary_store.py`
  - 加载内置包、社区包、个人词库及可选大型 SQLite。
  - 校验词条结构、控制导入数量、生成原子写入和有限备份。
  - 大型库使用 SQLite 只读连接和索引查询，不整体载入内存。

### 浏览器前端层

- `js/bpi_shared.js`
  - 提供 /bpi/* 接口客户端（会话令牌、请求封装、全部端点函数）、共享词库快照缓存、偏好读写、通用 DOM 工具、个人标签编辑弹窗、收藏保存弹窗和全局样式注入。
  - `openSavePromptDialog` 用 multipart 一次提交名称、备注与图片文件，正文只读展示，保存成功后回调刷新侧边栏。
  - `openManagerPanel` 通过 ComfyUI 侧边栏 API 打开管理面板，可指定定位分页与目标节点。
- `js/manager_panel.js`
  - 在 ComfyUI 侧边栏注册「双语提示词管理」面板，包含标签管理、词库、词库包、收藏四个分页。
  - 承担原节点内管理弹窗的全部职责：词条增删改、批量操作、个人词库导入导出、社区包与大型词库管理。
  - 助手设置不在侧边栏：同一文件的 `registerExtension` 用 `settings` 在 ComfyUI「设置」面板的「双语提示词检查器」分类下注册两项 ——「通用」（`appearanceControl()`）与「助手设置」（`assistantSettingsControl()`），表单都直接内嵌在设置面板右侧，配置仍写入 `assistant_store.py`。面板反复渲染会重建控件容器，所以每项的整块 DOM 只建一次后复用，避免输入到一半被清空。
  - 通用只提交 `appearance` / `language` 两个字段：`assistant_store.update()` 对 payload 里没给的字段一律取当前值，所以不会动翻译服务与密钥；助手设置的 payload 反过来已经不含这两项。
  - AI 两个后端各一整套配置（地址 / 模型 / 温度 / 超时 / 三条规则），键名前缀 `openai_` 与 `ollama_`，`ai_provider` 只决定当前读哪一套；切换后端不清空任何一套。地址白名单在 `assistant_store.normalize_ai_base_url()`：OpenAI 远端必须 https、http 仅限本机回环，Ollama 只认本机回环，且 `server.py` 发请求前会再校验一次（防手改配置文件）。
  - “标签管理”分页通过节点下拉列表挂载指定节点的标签翻译与词库搜索界面（DOM 直接移植，逻辑仍归属各节点闭包），节点删除时自动摘下。
  - 修改后通过 `panelSyncHub` 通知当前页面所有节点刷新。
  - “收藏”分页按需挂载并监听 `bpi:saved-prompts-changed`：卡片支持搜索、复制、删除、导出导入；「新建」没有选中节点时弹出节点选择器；「载入节点」先确认再调目标节点的 `_bilingualPromptInspector.setText`，覆盖不进 undo 栈。
- `js/bilingual_prompt.js`
  - 创建节点内可视化界面：英文文本/标签双模式、绿色中文镜像、联动选择、权重、删除、撤销重做与跨节点刷新。
  - 标签排序是结构化编辑：英文标签区支持指针拖拽（4px 阈值区分点击与拖动，拖动后吞掉 click/dblclick），明细表行首提供 `⠿` 手柄（带插入指示线与边缘自动滚动），`Alt+↑/↓` 键盘微调；三个入口都汇入同一个 `moveTokenTo` → `movePromptToken` → undo 栈管线。
  - 标签隐藏（临时排除出实际输出）只是“打标记”：标签留在文本里，卡片与明细行加删除线并灰化褪色，拖动/双击改权重/改色照常；剔除发生在输出时——`syncEffectiveOutput` 把去掉隐藏标签的文本同步进隐藏 widget `effective_text`（并置 `use_effective`），`nodes.py` 按它输出，旧工作流没有这两个 widget 时默认直通。明细表行内眼睛图标、英文标签 hover 浮出的眼睛角标在隐藏后变为眼睛斜线（取消隐藏）；明细表下方与英文标签区下方的“已隐藏”条负责逐个/全部恢复；清单存在 `node.properties.bpiHiddenTags`（随工作流保存），每次编辑把清单快照写进 undo 条目，撤销时文本与清单一起回滚。旧版工作流里当时被物理删除的隐藏标签，恢复时仍按旧锚点插回文本。
  - 标签翻译与词库搜索（标签管理）不再渲染进节点，其 DOM 由侧边栏“标签管理”分页挂载，节点高度恒为折叠尺寸。
  - 管理功能收敛为「标签管理」等入口按钮，打开侧边栏面板对应分页并定位到本节点。
  - 上游输入条（`.bpi-source-bar`）只在 `prompt` 端口真的连上时才渲染，未连线时零高度、界面与旧版一致。条内含接管开关、导入策略下拉和状态文案，等待确认时额外出现「继续运行」「放弃」。开关与策略存在 `node.properties.bpiUpstream`（随工作流保存）；放行时把节点当前文本 POST 回后端，因此输出始终等于放行那一刻节点上的内容。
- `js/parser.js`
  - 非破坏性切分标签，保留原始字符位置。
  - 识别纯标签、纯自然语言、指令正文和双边界混合文本。
  - 提供按具体出现位置删除、修改权重、移动重排、隐藏后恢复、机器翻译结果校验和语法诊断。
- `js/anima_sorter.js`
  - 把已解析内容稳定分类为九段 Anima 顺序。
  - 只重新排列现有项目，不主动生成新标签。
- `js/dictionary_tools.js`
  - 负责收藏/最近使用规范化、搜索排序和导入预览等纯逻辑。
- `js/panel_sync.js`
  - 提供当前页面内的发布/订阅中心，使不同节点与管理面板共享收藏、临时机器译和词库更新通知。
- `js/wheel_guard.js`
  - 在捕获阶段隔离扩展内部可滚动区域（含侧边栏管理面板）的滚轮事件，避免误缩放 ComfyUI 画布。

### 数据与工具

- `data/packs/*.json`：七个可独立启停的小型内置词库。
- `data/packs/manifest.json`：词库包顺序、元数据、只读状态和默认启用状态。
- `data/base_tags.json`：旧版兼容数据。
- `tools/build_large_dictionary.py`：把 ffdkj `tag.sqlite` 或旧四列 TSV 转换为扩展查询格式。
- `tools/build_community_release.ps1`：生成排除本机数据的公开发布包。
- `tests/`：解析、双边界、排序、跨节点同步、滚轮、作者链接、性能、存储及数据库转换测试。

## 3. 数据流

### 普通检查流程

```text
ComfyUI 原生 text 控件（工作流真值）
        │
        ├─→ Python pass_through → 英文提示词输出
        │
        └─→ 浏览器解析器
              ├─→ 英文标签视图
              ├─→ 中文镜像与来源/可信度
              ├─→ 语法和冲突诊断
              └─→ 未命中项批量查询大型词库
```

### 翻译与优化流程

```text
绿色草稿框
  → 用户点击仅翻译 / 翻译并优化 / 优化
  → 自然语言模式下「优化」改用 optimize_natural，走自然语言规则
  → /bpi/assistant/run
  → 纯词库、百度翻译或 AI（OpenAI 兼容 / Ollama）
  → 结果写回绿色暂存区
  → 用户点击“同步到英文输出”并确认
  → 更新原生 text 控件
```

任何助手失败都不应中断 Python 节点的英文透传。

### 词库分类整理流程

```text
词库页勾选个人词条（或点列表头「未分类 N」一键勾选）
  → 底部「提示词优化」
  → /bpi/assistant/categorize：逐条请求，恒走 AI，不跟随翻译服务
  → 模型回两行「分类: …」「中文名: …」，core/text.parse_category_result 解析
  → 弹窗逐条确认（取消 / 跳过 / 保存 / 全部保存）
  → 保存写个人词库，只改 category 与 chinese，其余字段原样带过去
```

只处理个人词库条目：内置词包、社区词包和大词库都是只读的，选中了也跳过。
分类候选由前端从词库现算，随每条请求一起发；模型找不到合适的分类时可以新建一个。


### 上游输入与暂停流程

```
执行器调用节点，prompt 有值
  → send_sync("bpi/upstream-arrived") 把文本推给前端
  → await future（节点函数是 async def，future 未完成时执行器把节点记为
    pending 并对下游加阻塞：下游不会执行，也不占用显卡）
  → 前端决定：透传则立即 resume（带上游原文）
              接管则按导入策略写入 text 控件，再 ack 表示“我在等用户”
  → 用户整理完点「继续运行」，resume 带上节点当前文本
  → future 完成，执行器解除阻塞，下游继续
```

无人接管（无浏览器、API 提交）时到点自动按上游原文放行；用户点 ComfyUI 取消或点「放弃」则抛中断终止本次运行。

关键约束：放行文本由前端带回，后端不读 widget、不保存任何提示词内容；无论接管还是透传，输出都等于放行那一刻节点上的文本或上游原文。

### 词库查询优先级

从高到低：

1. 个人词库及个人覆盖。
2. 当前启用的小型内置/社区词库包，按清单优先级合并。
3. 可选大型 Danbooru SQLite 精确查询。
4. 当前页面临时机器翻译，仅作为待确认显示，不自动持久化。

个人覆盖只覆盖同一规范化英文键。规范化过程会统一大小写、下划线、空格，但界面仍应尽量保留用户原始文本。

## 4. 状态与持久化边界

| 状态 | 保存位置 | 是否进入工作流 | 是否允许发布 |
|---|---|---:|---:|
| 英文实际提示词 | ComfyUI 原生 `text` 控件 | 是 | 随用户工作流，不属于扩展发布包 |
| 隐藏标签清单 | `node.properties.bpiHiddenTags` | 是 | 否，随用户工作流 |
| 上游接管开关与导入策略 | `node.properties.bpiUpstream` | 是 | 否，随用户工作流 |
| 挂起中的等待（future） | 后端进程内存 | 否 | 否，进程重启即消失 |
| 版面展开、高度、收藏、最近使用 | 浏览器本地存储 | 否 | 否 |
| 临时机器翻译/待确认 | 当前页面共享内存 | 否 | 否，刷新即失效 |
| 个人词库 | `data/user_tags.json` | 否 | 否，干净发布包必须为空或不存在 |
| 个人词库备份 | `data/backups/` | 否 | 否 |
| 社区包启停 | `data/pack_settings.json` | 否 | 不应携带个人选择 |
| 大型词库启停 | `data/large_dictionary.json` | 否 | 不应携带个人选择 |
| 大型词库 | `data/danbooru_tags.sqlite3` | 否 | 禁止打包或提交 |
| 助手配置 | ComfyUI 用户目录 `bilingual-prompt-inspector` | 否 | 禁止打包或提交 |
| 收藏的提示词 | 用户目录 `bilingual-prompt-inspector/saved_prompts/` | 否 | 禁止打包或提交 |
| 安装身份 | 扩展 `data/runtime/installation_id` | 否 | 禁止打包或提交 |

## 5. 解析模型

解析器必须同时满足“能联动具体标签”和“不破坏自然语言”两个互相拉扯的目标。

- `splitPrompt` 按顶层逗号切分，同时保护括号、权重和尖括号语法。
- `detectInputMode` 根据标签数量、句法信号和自然语言结构判断模式。
- 混合模式记录 `naturalStart` 与 `naturalEnd`，因此支持：
  - 标签 → 白话文；
  - 白话文 → 标签；
  - 标签 → 白话文 → 标签。
- 自然语言块内部的逗号不能继续拆成标签。
- 白话文末尾逗号不能被误判为空标签；纯标签流连续逗号仍应报警。
- 后置标签只有在连续短项和质量、人数、外观、环境等强信号足够时才重新拆分，以避免把英文从句误当标签。

所有标签都携带原文起止位置。删除、权重修改、移动重排和三处联动必须依赖“具体出现位置”，不能只按规范化文本匹配，否则重复标签会一起被改动。

`movePromptToken`（拖拽排序的文本层）依赖切片几何模型：`splitPrompt` 把每个标签的前导/尾随空白留在自己的切片内，因此 token 之间的 gap 是纯分隔符（逗号与换行的组合），而 `parsePrompt` 返回的 `raw` 是去除空白后的核心。重排按“提取—插入”建模：移除标签时恰好闭合一个相邻分隔符（优先保留含换行的那个，多行排版不被合并），插入时继承落点分隔符（纯逗号统一规范化为 `", "`），被挤开的标签获得新的 `", "`。整份文本只由 `prefix + 各 token 的（入边, 前导空白, 核心, 尾空白）+ suffix` 重新拼装，不能用 `raw` 直接拼接——否则空白会静默丢失（该 bug 曾导致 `"c, a, b"` 变成 `"c, a,b"`）。自然语言块作为单个 token 整体移动，内部逗号不会被拆开。

`restorePromptToken`（隐藏后恢复的文本层）不新增切分逻辑：先把待恢复的核心切片追加到文本尾部（并把原文本的尾部空白、尾部逗号挪到切片之后，让它们继续落在 `suffix` 上），再复用 `movePromptToken` 把它移到记忆中的邻居标签之后（`afterRaw`）；`afterRaw === null` 表示它原本就是第一个标签，锚点已不存在时则留在末尾。这样权重标签、`<lora:>`、`BREAK` 和自然语言块都能按记录的 `raw` 原样整体恢复。隐藏本身直接复用 `removePromptToken`，因此隐藏/恢复不需要任何新的切分规则。

## 6. Anima 排序模型

当前顺序固定为：

1. 质量、元数据、年份、安全。
2. 人数。
3. 角色。
4. 作品/系列。
5. 画师。
6. 外观。
7. 其他标签（表情、动作、姿势、镜头等）。
8. 环境、背景、光线。
9. 自然语言。

分类优先使用词库元数据，再使用本地规则。排序必须稳定，必须保留标签正文、权重、`@`、`<...>`、`BREAK`/`AND` 等结构，并在应用前预览。

## 7. 本地接口与安全边界

- `/bpi/session` 仅在通过同源检查后发放进程级随机令牌，并禁止缓存。
- 其他 `/bpi/*` 路由都要求 `X-BPI-Token` 且再次检查同源。
- 助手请求体上限为 256 KB；一般 JSON 上限为 8 MB。
- 助手最多两个并发任务，默认每分钟最多 30 次请求。
- 外部非本机 HTTP 地址被拒绝，外部服务要求 HTTPS。
- Key 只由后端保存；公开配置只返回 `ai_api_key_configured` 与 `baidu_secret_key_configured` 布尔值，不返回密钥明文。
- 收藏配图 `GET /bpi/saved-prompts/{id}/image` 只校验同源（`<img>` 标签带不了自定义请求头，不能要求令牌），只按 id 返回本目录下的图片文件，不做路径拼接。

这套保护用于减少跨站网页和误操作风险，不是登录系统、防火墙或多用户权限隔离。能访问完整 ComfyUI 页面的人仍属于可信用户。不得宣称扩展可以安全地把未认证的 ComfyUI 暴露到公网。

## 8. 兼容性重点

- 不要更改节点类名 `BilingualPromptInspector`、输入名 `text`、返回类型或类别，除非提供迁移方案。
- 原生文本控件即使由扩展提供额外编辑投影，也必须保持正常序列化和输出。
- 侧边栏管理面板依赖 `app.extensionManager.registerSidebarTab`；旧版前端会降级为仅节点内功能并在控制台提示，节点本身的检查、翻译与搜索不受影响。
- 前端依赖 ComfyUI DOM Widget/PrimeVue 文本控件结构，升级 ComfyUI 后应重点回归空节点、旧工作流、文本编辑和标签联动。
- `panel_sync` 只解决同一页面多节点同步；跨标签页、跨浏览器和跨设备不是当前承诺。
- 任何解析增强都要同时测试末尾逗号、权重、重复标签、自然语言多逗号和夹心结构。

## 9. 已知工程债

- **单文件过大（已拆六块 + 显式 store + render 函数化）**：`js/bilingual_prompt.js` 从 4546 行降到 3218 行。
  - `js/bpi_store.js`（129 行）—— 节点状态与偏好：`createStore({ node, textWidget })` 返回 `{ node, textWidget, state, hooks, storedMode, storedFillHeight }`。每个面板（每个节点）一份，多节点互不共享。主文件在 `renderNow` 之后调 `bindStoreHooks(store, {...})` 把 `render / updateText / setStatus / applyTokenWeight` 等填进 `hooks`；三个高度常量也在这里导出，供主文件与尺寸模块共用。
  - 功能模块统一收 `{ store }`（个别还需要一两个额外依赖），内部 `const { state, textWidget } = store` 取稳定引用，回调一律 `store.hooks.xxx()`（**不能提前解构**，bind 发生在后面）。
  - 已拆出的功能模块：
    | 文件 | 行数 | 职责 | 额外依赖 |
    |---|---|---|---|
    | `bpi_line_breaks.js` | 123 | 换行块数据层（gap 读写、插入/删除/移动）| — |
    | `bpi_editor_modal.js` | 365 | 标签编辑弹窗（权重与颜色 / 编辑原文 / 词条信息）| — |
    | `bpi_chip_drag.js` | 412 | 拖拽与实时预览（含明细表行）| `englishTokenView`、`clickGuard` |
    | `bpi_hidden.js` | 224 | 隐藏标签、「唯一」开关、输出管道（effective_text）| `buildTokenCard`（惰性）|
    | `bpi_shortcut.js` | 74 | 撤销/重做、顺序微调 | `setHiddenTags`、`setUniqueKeys` |
    | `bpi_node_size.js` | 208 | 节点尺寸与高度（自动高度、手动拉伸、适应高度，共 12 个函数）| `refs`（6 个 DOM）、`persistPreferences` |
  - 这样以后拆新块时参数表不再随功能膨胀，一个 `store` 就够；要新增能力就往 `hooks` 里加一项。
  - 剩下的候选：翻译批处理、卡片渲染、明细表、字典搜索（与 `render` 咬得紧，风险最高）。`render` 已把明细表与问题面板抽成同文件内的具名函数（306 → 57 行），不再作为候选；继续拆的前提是先把这些 DOM 收进 `store.refs`。实测主文件 0 个疑似死代码、连续 6 行重复只有 2 处，行数主要来自 172 次 `element()` 与 76 处 `addEventListener` —— 再搬模块的收益低于风险。
- **UI 层没有自动化测试**：`tests/` 覆盖的是 `parser`（100+ 断言）和几个纯逻辑模块。拆模块后有 `tests/test_module_deps.mjs` 的静态体检（漏 import、漏传参、import→export 链接），能抓到浏览器模块链接失败这类 `node --check` 查不出的问题；DOM 初始化顺序、拖拽落点与节点高度仍只能手测。
- **拖拽落点的历史坑**：`targetIndex` 表达不了「换行之前 / 之后」，必须配合 `beforeBreak` / `afterBreak` 两个标记；动这块之前先读 `js/parser.js` 里 `movePromptToken` 的注释，以及仓库根目录 `bug.md` 的复盘记录。
- **动画与无障碍**：系统开了 `prefers-reduced-motion` 时，首次进入会把拖动预览与增删动画关掉（标记 `bpi.reducedMotion.v1`，只做一次）；弹窗与提示条的入场动画由各自的 `@media` 规则压成瞬时，不靠开关。
