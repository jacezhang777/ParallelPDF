# ParallelPDF

[简体中文](README.md)

**ParallelPDF - reading, in parallel.**

ParallelPDF is a dual-pane PDF reader for Windows. Read an original and its translation side by side, with independent navigation, zoom, and search. Add alignment points to keep corresponding sections in sync when the two editions have different pagination or front matter.

This project was developed using **Vibe Coding** and generated with **Codex**.

## Screenshot

![ParallelPDF showing an English sample on the left and a Chinese sample on the right](docs/images/parallelpdf-dual-pane.png)

## Download and launch

Download the portable Windows x64 package, `ParallelPDF-1.0-win-x64.zip`, from **Releases → v1.0**.

Extract the entire portable archive to a folder you can write to, then run `ParallelPDF/ParallelPDF.exe`. Keep the `bin` folder beside the executable. The application requires Windows x64, .NET Framework 4.8, and Microsoft Edge WebView2 Runtime. [Download WebView2 Runtime](https://developer.microsoft.com/en-us/microsoft-edge/webview2/#download-section)

## Read side by side

1. Open a PDF in each pane. Either pane can display a document in any language.
2. Synchronized scrolling is enabled by default and follows relative progress. To align a section, pause synchronization, scroll both panes to the matching passages, then click `设为对应位置` (set alignment point). You can add multiple points throughout the documents.
3. Drag the divider to resize the panes. Double-click it or click `恢复双栏左右等宽` to restore equal widths.
4. Reading progress is recorded automatically. Click `恢复上次阅读` (restore last session) after launching to reopen the PDFs and restore your position, zoom, and alignment points.

## Bookmarks and annotations

Open `☆ 书签` (bookmarks) in either pane to browse the PDF’s outline or add, rename, and delete bookmarks. Select text to highlight it or add a note. The annotation manager can filter annotations across both documents by file, color, or keyword, and jump to the selected passage. Scanned PDFs need a selectable text layer for text highlighting.

Edits appear in the window as you work. **Click Save (`保存`) or press Ctrl+S to write them back to the original PDFs.** To keep the original file, use the annotation manager’s **Save PDF copy** option. When you close the app or replace the last pane showing a modified PDF, you can save, discard, or cancel. PDF permissions and annotation locks determine which edits are available.

On first launch, ParallelPDF creates `cache` beside the executable. `cache/reading-data` stores recent file paths, reading positions, pane widths, and sync settings. `cache/webview2-data` stores WebView2 settings and cache files. Saved bookmarks and annotations travel with the PDFs. To carry over reading progress, also copy `reading-data` and keep the PDF paths the same.

## Build from source

On Windows x64, install Node.js 24.x, the .NET SDK (the release was built with 9.0.301), and the .NET Framework 4.8 Developer Pack. [Download the Developer Pack](https://dotnet.microsoft.com/en-us/download/dotnet-framework/net48)

Run these commands in PowerShell from the repository root.

```powershell
npm ci --omit=optional
dotnet restore webview/ParallelReader.WebView.csproj --source https://api.nuget.org/v3/index.json
npm run build:webview
npm start
```

A fresh source checkout needs an internet connection to restore dependencies. After building, you can also run `dist/ParallelPDF/ParallelPDF.exe` directly.

Run `npm run dist:webview` to produce `dist/ParallelPDF-1.0-win-x64.zip`.

The reader interface lives in `src/`, the WinForms and WebView2 host in `webview/`, and the build and packaging scripts in `scripts/`. The app uses PDF.js 6.5.438 and WebView2 SDK 1.0.4314.35.

## License

The project is licensed under the MIT License. Third-party notices ship with the respective components and in `bin/licenses`. [MIT License](LICENSE) · [v1.0 release notes (Chinese)](RELEASE-NOTES.md)
