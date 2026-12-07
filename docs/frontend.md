# 前端维护入口

zNote 使用 Vue 3 组织窗口界面，CodeMirror 6 保存正文、选区和撤销历史。整理界面时优先保持这一状态边界，避免把全文复制到组件状态（已保存基线同样复用 CodeMirror 结构共享的 `Text` 对象 `savedDoc`）。

## 模块归属

| 位置 | 职责 |
| --- | --- |
| `src/App.vue` | 文档与标签编排、EditorView 生命周期、原生文件与会话恢复 |
| `src/document.ts` | 运行时文档类型、`savedDoc: Text`、格式识别、安全行列裁剪、文件大小阈值与编码选项 |
| `src/composables/useLayoutPrefs.ts` | 主题、字号、分栏比例、专注模式、最大化状态与显式错误级别 Toast 提示 |
| `src/composables/useUpdater.ts` | 更新检查、后台下载进度与安装重启编排 |
| `src/composables/useFormatWorker.ts` | 惰性启动的 JSON 格式化/转义 Worker 桥接与异常恢复 |
| `src/composables/useContextMenu.ts` | 分区域右键菜单构建、输入框与编辑器剪贴板操作 |
| `src/components/AppTitlebar.vue`、`AppFooter.vue` | 顶栏菜单与窗口控件、底栏大纲开关/大文件提示/编码与字符统计 |
| `src/components/JsonPreviewPane.vue` | JSON 结构预览（超过 400 行自动虚拟滚动）与压缩/展开文本预览 |
| `src/components/DocumentTabs.vue`、`DocumentOutline.vue` | 标签栏、大纲的显示与事件；不拥有正文或保存逻辑 |
| `src/components/AppDialog.vue`、`SettingsDialog.vue` | 弹窗焦点循环与返回、设置界面；设置变化通过事件回到文档所有者 |
| `src/components/OptionSelect.vue`、`ThemeCheckbox.vue`、`ContextMenu.vue` | 共享控件及键盘、弹层交互（下拉仅在展开时挂载全局监听） |
| `src/editor/config.ts` | CodeMirror 语言扩展、中文词条和引用主题变量的语法样式 |
| `src/editor/search-panel.ts` | CodeMirror 搜索面板装饰与拖动（轻量静态 SVG 图标与指针捕获清理） |
| `src/editor/preview-sync.ts` | 当前编辑视图与预览 DOM 的锚点缓存、滚动映射与块高亮；不存储正文 |
| `src/preview.ts`、`live-markdown.ts`、`diagram.ts` | Markdown 安全渲染（含块级 LRU 缓存）、原位扩展和图表渲染（含 SVG LRU 缓存） |
| `src/csv-options.ts`、`csv.ts`、`csv-engine.ts`、`csv-client.ts`、`CsvPreview.vue` | 无依赖 CSV 配置类型与后台 Worker 解析、无闪烁虚拟滚动表格 |
| `src/export.ts` | Markdown 导出（按需动态加载 `docx` 与 `pdfmake` + 内置 Noto Sans SC） |
| `src/session.ts` | 会话结构验证与版本兼容，以及含撤销历史的 EditorState 序列化 |

## 样式归属

`src/style.css` 仅作为导入入口；`src/styles/` 按以下顺序组织：

- `tokens.css`：Light / Dark 色彩、字体、字号和语法颜色，是应用主题的唯一来源。CodeMirror、Markdown 代码块、JSON 预览与图表引用这些值。
- `base.css`：基础元素、字体继承及滚动条。
- `chrome.css`：窗口、标题栏、标签栏、大纲与状态栏。
- `content.css`：Markdown、JSON、CSV、公式与图表内容。
- `editor.css`：CodeMirror 与原位编辑布局；保留覆盖其注入样式所需的优先级。
- `controls.css`：菜单（含 `[aria-checked='true']` / `[aria-pressed='true']` 勾选态）、设置、下拉、复选框、弹窗与搜索面板。

新增规则应修改所属文件中的现有定义，避免在入口末尾追加覆盖。布局通过桌面窗口验证；不加入与产品范围无关的移动端样式。组件私有定位可保留 scoped CSS，共享外观由上述样式文件负责。

## 状态与验证要点

`document.ts` 的 `displayFormatFor` 在超过 100 万 UTF-16 字符时将 Markdown / JSON 显示格式降为 TXT，应用于打开、会话恢复、格式切换和编辑跨阈值；`editor/config.ts` 同时阻止大文档创建语言扩展。大文件在 `refreshDerived()` 中先判断长度阈值，再决定是否扁平化正文；脏状态通过 CodeMirror 结构共享 `doc.eq(note.savedDoc)` 判定，不在主线程为大文件复制全文。

CSV 由 `csv.worker.ts` 承载 Papa Parse 与 `csv-engine.ts` 的 `Uint32Array` 偏移索引，`CsvPreview.vue` 仅请求可见行列窗口并在滚动切换窗口期间保持表格挂载以消除闪烁；列宽拖拽在松手时提交，避免高频重建数组和触发恢复写入。JSON 预览使用 `shallowRef` 并在超过 400 行时启用虚拟窗口。

标签数组使用 `shallowRef`，仅在 `dirty`、格式或阈值状态变化时刷新数组。大纲当前章节基于缓存的扁平列表二分查找。异步剪贴板、格式化、保存均核对文档身份与版本（`metaVersion` 与正文 `savedDoc` 分离校验）。

TypeScript 已启用未使用变量和参数检查。运行 `pnpm test` 和 `pnpm build` 验证类型、单测与构建产物；提交后的打包、安装要求见 `AGENTS.md`。
