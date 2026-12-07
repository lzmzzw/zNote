# 后端维护

zNote 的 Rust 后端仅提供本地文件、会话恢复与单实例关联打开能力，没有数据库、网络服务或文件监听器。外部修改在保存时通过内容 revision 检测。

## 模块与执行

- `src-tauri/src/lib.rs`：应用启动、共享状态、路径归一化（`canonical_key`）、关联打开队列及命令注册。
- `commands.rs`：原生打开/保存/导出对话框（绑定主窗口父句柄；另存为定位原目录）、路径授权与撤销（`native_revoke_path`）；磁盘保存的校验和替换在进程内串行执行，避免并发旧版本互相覆盖；`native_save` 返回 `SavedDocument` 省略正文回传；`native_export` 通过 `tauri::ipc::Request` 原生二进制传输，避免大文件 JSON 整数数组膨胀。
- `native_read_only` / `native_make_writable`：仅接受原生层已授权的文件路径，分别读取只读属性和清除只读限制；属性修改与保存共用写入互斥，不修改正文或 revision。Windows 仅清除只读位，Unix 仅增加所有者写权限；不调整 ACL 或提权。
- `document.rs`：单次打开预分配读取、UTF-8 无 BOM 零拷贝解码、显式 UTF-32 BOM 拒绝、无损编码、换行处理、流式 SHA-256 与原子替换；Windows 替换校验 `expected != Some(None)` 并调用 `temp.keep()`，macOS/Unix 替换前检查只读并保留原文件权限位。
- `recovery.rs`：持有独立互斥锁与损坏保护标记（读取失败后拒绝静默覆盖）；直接读写原始会话 UTF-8 文本而不构建 `serde_json::Value` DOM，将原生授权路径独立保存到同目录 `approved-paths.json`（兼容一次性迁移旧版内嵌 `approvedPaths`），支持关闭标签时裁剪授权集合；定时自动保存与退出前落盘可分别控制 `sync_all`。
- `macos.rs`：原生应用/编辑/窗口菜单、Finder 文件打开与基于前端就绪状态的 `ExitRequested` 保护。
- `src-tauri/windows/open-with.nsh`：Windows 可选打开方式、通用右键入口、旧版自动关联迁移与卸载清理。`text-extensions.nsh` 仅定义候选扩展名，不是读取白名单；打开队列接受任意扩展名和无扩展名的现存文件，内容由 `document.rs` 解码校验。Windows 主配置不使用会接管默认值和图标的 `bundle.fileAssociations`；macOS 的 Finder 格式声明保留在平台覆盖配置 `tauri.macos.conf.json` 中并与 Windows 候选扩展名同步。
- `src-tauri/windows/file-icons.nsh`：`zNote.Text`、`zNote.Markdown`、`zNote.CSV` 三个 ProgID 的图标、命令、OpenWithProgids 与 RegisteredApplications/Capabilities 注册及卸载清理；用户通过 Windows 默认应用界面选择，不写 UserChoice。ICO 随资源复制到安装目录的 `icons/file-types/`。

对话框保持异步；文件读写、内容哈希、编码和恢复处理放入 Tauri blocking 工作线程，不在同步命令中执行长时间文件操作。工作线程错误传播到前端；不持有授权集合锁跨越文件 IO 或 await。WebView CSP 禁用远程连接、插件与内嵌框架，更新请求完全由 Rust 侧 `tauri-plugin-updater` 发起。

## 文件与恢复边界

单文件最多 100 MiB，导出最多 40 MiB，会话最多 256 MiB。磁盘 revision 使用 64 KiB 缓冲，避免为校验额外读取整篇正文；换行检测不分配全文副本，换行转换无变化时借用正文。保存拒绝 NUL、混合换行和有损编码，避免生成无法再次打开的文档。

Windows 使用 `ReplaceFileW` 保留原文件属性和附加数据流，失败不退化为直接截断写入；同目录临时文件先 sync，再校验并替换。进程内保存互斥不等于跨进程 CAS：其他程序仍可能在最终校验与替换之间修改文件。macOS / Unix 分支在替换前检查只读属性并保留原有权限模式；本机实测验收覆盖 Windows，macOS 产出与单测在 GitHub Actions `aarch64-apple-darwin` runner 上执行。

会话在写入前检查 256 MiB 字节上限；失败不触及旧快照。恢复授权仅取自原生层已选择路径集合（`approved-paths.json`），前端提交的 `activePaths` 仅用于交集裁剪、不能新增授权。旧版数组草稿继续兼容。路径授权是本地编辑器边界，不抵御能篡改本机应用数据的同用户进程。

## 验证入口

在仓库根目录使用 PowerShell：

```powershell
. ./scripts/msvc-environment.ps1
cargo fmt --manifest-path src-tauri/Cargo.toml -- --check
cargo test --manifest-path src-tauri/Cargo.toml --lib --locked
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --locked -- -D warnings
cargo test --manifest-path src-tauri/Cargo.toml --release --lib --locked document::tests::benchmark_large_document -- --ignored --nocapture
```

测试覆盖编码（含 UTF-32 BOM 显式拒绝与零拷贝解码）、换行、流式校验边界、路径归一化与授权裁剪、并发旧版本保存、外部删除/冲突、只读与 Windows 附加数据流、会话超限保留旧快照、旧版授权迁移及关联类型配置。安装版仍需核对原生保存及退出重启恢复。
