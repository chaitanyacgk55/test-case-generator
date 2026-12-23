# SAP Cloud ALM Test Case Generator — tester release

Version 0.1.0, built 2026-12-21.

Turns a functional design (FD), a key user document (KUD) and the scope items' standard test scripts
into SAP Cloud ALM manual test cases, as a workbook you can import into Cloud ALM.

It runs on Windows and on a Mac. Nothing to install: this folder carries the app, Node.js and a
portable VS Code.

**User guide:** open `docs/user-guide/index.html` in your browser (double-click it). It shows every
screen, step by step: setting up, the three starting points, the gap questions, the test case cards,
the quality report and the Cloud ALM workbook. The same guide as a PDF, to print or send:
`docs/user-guide/Test-Case-Generator-User-Guide.pdf`. **Demo video:** `docs/demo/Test-Case-Generator-demo.mp4`.

## Start on Windows

1. **Extract the whole zip** (right-click it, **Extract All**). If it came by email or Teams, first
   right-click the zip, choose **Properties**, tick **Unblock**, click **OK**.
2. **Set the model:** copy `.env.example` to `.env` in this folder, open `.env` in Notepad and set
   the model settings your project team gave you. Never send your `.env` to anyone.
3. **Double-click `Start-TestCase-Generator.bat`.** The app opens in your browser. Keep the black
   window open while you test; close it to stop the app.

## Start on a Mac

1. **Copy the zip itself to your Mac**: a folder unpacked on Windows loses what a Mac needs to run it.
   Double-click the zip in Finder, then move the `S4HPC_TestCase_Generator` folder it makes out of
   Downloads to your home folder (Finder > Go > Home).
2. **Double-click `Start-TestCase-Generator.command`** (Finder may show it as
   Start-TestCase-Generator, with a Terminal icon; the `.bat` files are for Windows). The first time,
   macOS says it cannot verify the file: click **Done**, open **System Settings > Privacy & Security**,
   scroll down to "Start-TestCase-Generator.command was blocked" and click **Open Anyway**, then
   **Open**, with your Mac password if asked. macOS asks only once.
3. **Set the model:** the first start makes `.env` from `.env.example` and opens it in TextEdit. Set
   the model settings your project team gave you (type the values without quotation marks), save,
   close TextEdit, and double-click `Start-TestCase-Generator.command` again. Never send your `.env`
   to anyone.
4. The app opens in your browser. Keep the Terminal window open while you test; close it to stop the
   app (click **Terminate** if asked).

Finder hides files whose names start with a dot, such as `.env`: press Cmd+Shift+. (period) to show
them.

The app runs only on this computer (127.0.0.1). Documents you upload are sent to the configured model
provider: use only documents you are allowed to share.

## In VS Code (optional)

`package\Open-VS-Code.bat` on Windows, `package/Open-VS-Code.command` on a Mac with Apple silicon (M1
or later), opens this folder in a portable VS Code (set up on first use, about a minute). Edit `.env`
there, and start the app with **Terminal > Run Build Task** (Ctrl+Shift+B; Cmd+Shift+B on a Mac).
**Terminal > Run Task > Open the user guide** opens the user guide.
When VS Code asks whether you trust the authors of the files, choose **Yes, I trust the authors**. On
an Intel Mac, use a VS Code installed from your company's Self Service, or skip VS Code: the app does
not need it.

## What is in this folder

| | |
| --- | --- |
| `Start-TestCase-Generator.bat` | Starts the app in your browser (Windows) |
| `Start-TestCase-Generator.command` | The same on a Mac |
| `.env.example` | Model settings to copy to `.env` |
| `docs/user-guide/index.html` | The user guide, with a screenshot of every screen: open it in your browser |
| `docs/user-guide/Test-Case-Generator-User-Guide.pdf` | The same guide as a PDF |
| `docs/demo/Test-Case-Generator-demo.mp4` | The demo video: each starting point, from upload to the Cloud ALM workbook |
| `docs/TESTER-GUIDE.txt` | What to test, step by step, and troubleshooting |
| `docs/TEST-FEEDBACK.csv` | Your findings, one row per run: send it back to the team |
| `testcase-generator/` | The application |
| `package/` | Node.js for Windows (`node/node.exe`) and Macs (`node/mac-arm64` for Apple silicon, `node/mac-x64` for Intel); VS Code for Windows and Apple silicon Macs (unpacked on first use); `Open-VS-Code.bat` and `.command`; and `manifest.json` with every file's size and SHA-256 |
