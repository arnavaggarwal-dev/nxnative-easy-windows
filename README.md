# nxnative Easy for Windows and Linux

The Mac launcher's screens and design, for Windows and Linux, built with **Tauri** (Rust + the system web view). It builds
iPhone / iPad games with [nxnative](https://github.com/seedds/nxnative) on GitHub's free macOS runners, so you need no Mac
and no Xcode.

One small file per platform, nothing to install:

| Platform | File | Size |
|---|---|---|
| Windows 10/11 | `nxnative-Easy-windows.exe` (single exe; uses the WebView2 that ships with Windows) | ~9 MB |
| Linux x86_64 | `nxnative-Easy-linux-x86_64.AppImage` (`chmod +x`, run) | ~80 MB (bundles WebKitGTK) |

Get them from the latest **Releases** page, or from the **Actions** tab (artifacts of any run).

## How it works

1. **Connect GitHub** once with a token (`repo` and `workflow` scopes) or your GitHub CLI login. The app creates
   `nxnative-runner` (public, free macOS minutes) and a private `nxnative-build` on your account, and writes the workflow.
2. **Add game**: choose the game folder, the optional DLC folder and your `prod.keys`. The app reads the title ID from the
   files, checks the game has an nxnative profile, and tells you which files are base, update and DLC.
3. **Prepare game**: it uploads the files to your private repo, starts the build, watches it (about 90 minutes for large
   games), downloads the IPA, verifies its sha256 and saves it to the folder you chose. Everything resumes after a crash or a
   flaky connection (Range-resumable downloads, resumable uploads).

Your files stay where they are. `prod.keys` is stored as an encrypted secret in your own runner repository; the app only
remembers its location. On Windows the default output folder is on a non-system drive, never `C:` unless you pick it.
The GitHub token is kept in the app's data folder (owner-only permissions where the OS supports them).

## Develop

Needs Node 22, Rust (stable) and, on Linux, `libwebkit2gtk-4.1-dev libgtk-3-dev libssl-dev`.

```bash
npm ci
npm test              # Rust unit + end-to-end tests against a fake GitHub (needs node)
npm run dev           # run the app
npm run build:win     # single exe   (on Windows)
npm run build:linux   # AppImage     (on Linux)
```

Layout: `src-tauri/` is the Rust app (`github.rs` REST client, `switchfiles.rs` title-ID detection, `pipeline.rs` the whole
build, `app.rs` the window commands); `src/renderer/` is the UI (plain TypeScript, no framework).

## Credits and licences

MIT. Uses [seedds/nxnative](https://github.com/seedds/nxnative) as the build engine, and the game catalogue, design system
and illustrations of [nalancer08/nxnative-easy](https://github.com/nalancer08/nxnative-easy) (MIT, see
`LICENSE-nxnative-easy-MIT`). Game artwork is fetched at runtime from that repository. Icons: Lucide (ISC). This project is
not affiliated with Nintendo or Apple; bring your own legally obtained game files and keys.
