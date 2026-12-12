# ParallelPDF

[English](README.en.md)

**ParallelPDF - reading, in parallel. 平行阅读，由此开始。**

ParallelPDF 是一款 Windows 双栏 PDF 阅读器。你可以把原著和译本放在同一个窗口，两侧分别翻页、缩放和搜索。遇到两本书页数不同，或译本多出一篇序言时，可以用「设为对应位置」对齐章节，再继续同步滚动。

本项目采用 **Vibe Coding** 方式开发，使用 **Codex** 工具生成。

## 界面截图

![ParallelPDF 双栏阅读界面，左侧为英文示例，右侧为中文示例](docs/images/parallelpdf-dual-pane.png)

## 下载与启动

在本仓库的 **Releases → v1.0** 下载 Windows x64 便携包 `ParallelPDF-1.0-win-x64.zip`。

完整解压便携包到当前用户可写的目录，然后打开 `ParallelPDF/ParallelPDF.exe`。请将 EXE 和旁边的 `bin` 放在一起。运行环境为 Windows x64、.NET Framework 4.8 和 Microsoft Edge WebView2 Runtime。若启动时提示缺少 WebView2，可安装微软提供的 Evergreen Runtime。[WebView2 官方下载](https://developer.microsoft.com/en-us/microsoft-edge/webview2/#download-section)

## 对照阅读

1. 在左右栏各打开一份 PDF。两栏都支持任意语言，缩放和页码可以分别调整。
2. 「同步滚动」默认按两份文档的相对进度联动。遇到章节错位时，暂时关闭同步，把两边的对应段落移到阅读区顶部，点击「设为对应位置」。可以沿书添加多个校准点。
3. 拖动分隔条分配阅读空间。双击分隔条，或点击「恢复双栏左右等宽」，可以恢复居中。
4. 程序会自动记录阅读进度。下次启动时，点击「恢复上次阅读」即可重新打开两份 PDF，恢复位置、缩放和校准点。

## 书签与标注

点击任一栏的「☆ 书签」可以查看 PDF 自带的分级目录，也可以添加、重命名或删除书签。选中正文后，点击「高亮」或「批注」即可标记段落。「全部标注管理」可以按文档、颜色或关键词查找两栏中的标注，并跳转到原文。扫描件需要有可选择的文字层才能按文字高亮。

编辑后先在窗口内预览。**点击「保存」或按 Ctrl+S，会将改动写回对应的原 PDF**，之后复制或分享该文件也会带上书签和标注。要保留原件，可以在标注管理中选择「另存 PDF 副本」。有待保存的改动时，退出或替换最后一个显示该文件的阅读栏，会出现「保存」「不保存」「取消」三个选项。文档权限和批注锁定状态决定哪些内容可以编辑。

首次运行时，程序会在 EXE 旁创建 `cache`。最近阅读的文件路径、阅读位置、栏宽和同步设置在 `cache/reading-data`，WebView2 配置和缓存在 `cache/webview2-data`。换电脑时，复制已保存的 PDF 可以带走书签和批注。要同时保留阅读进度，请另行复制 `reading-data` 并保留 PDF 的路径。

## 从源码构建

在 Windows x64 上安装 Node.js 24.x、.NET SDK 9.0.301 和 .NET Framework 4.8 Developer Pack。[Developer Pack 官方下载](https://dotnet.microsoft.com/en-us/download/dotnet-framework/net48)

在仓库根目录打开 PowerShell，执行以下命令。

```powershell
npm ci --omit=optional
dotnet restore webview/ParallelReader.WebView.csproj --source https://api.nuget.org/v3/index.json
npm run build:webview
npm start
```

首次从仓库构建需要联网还原依赖。构建完成后，也可以直接运行 `dist/ParallelPDF/ParallelPDF.exe`。

运行 `npm run dist:webview` 可构建并生成便携包 `dist/ParallelPDF-1.0-win-x64.zip`。

阅读界面在 `src/`，WinForms / WebView2 宿主在 `webview/`，构建和打包脚本在 `scripts/`。阅读器使用 PDF.js 6.5.438 和 WebView2 SDK 1.0.4314.35。

## 许可证

项目源码采用 MIT 许可证。许可证原文在源码根目录的 `LICENSE`，分发包中的第三方许可随相关组件和 `bin/licenses` 提供。[v1.0 发布说明](RELEASE-NOTES.md)
