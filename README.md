# nxnative Easy for Windows and Linux

The Mac launcher's screens and design, for Windows and Linux. It builds iPhone / iPad games with
[nxnative](https://github.com/seedds/nxnative) on GitHub's free macOS runners, so you need no Mac and no Xcode.

One download per platform, nothing to install:

| Platform | File |
|---|---|
| Windows 10/11 | `nxnative-Easy-<version>-windows.exe` (single portable exe) |
| Linux x86_64 | `nxnative-Easy-<version>-linux-x86_64.AppImage` (`chmod +x`, run) |

Get them from the latest **Releases** page, or from the **Actions** tab (artifacts of any run).

## How it works

1. **Connect GitHub** once with a token (`repo` and `workflow` scopes) or your GitHub CLI login. The app creates
   `nxnative-runner` (public, free macOS minutes) and a private `nxnative-build` on your account, and writes the workflow.
2. **Add game**: choose the game folder, the optional DLC folder and your `prod.keys`. The app reads the title ID from the
   files, checks the game has an nxnative profile, and tells you which files are base, update and DLC.
3. **Prepare game**: it uploads the files to your private repo, starts the build, watches it (about 90 minutes for large
   games), downloads the IPA, verifies its sha256 and saves it to the folder you chose. Everything resumes after a crash or a
   flaky connection.

Your files stay where they are. `prod.keys` is stored as an encrypted secret in your own runner repository; the app only
remembers its location. Windows defaults to a non-system drive for output, never `C:` unless you pick it.

## Develop

```bash
npm ci
npm test            # 24 tests against a fake GitHub
npm start           # build and run
npm run dist:win    # single exe   (on Windows)
npm run dist:linux  # AppImage     (on Linux)
```

## Credits and licences

MIT. Uses [seedds/nxnative](https://github.com/seedds/nxnative) as the build engine, and the game catalogue, artwork
approach, design system and illustrations of [nalancer08/nxnative-easy](https://github.com/nalancer08/nxnative-easy)
(MIT, see `LICENSE-nxnative-easy-MIT`). Game artwork is fetched at runtime from that repository. Icons: Lucide (ISC).
This project is not affiliated with Nintendo or Apple; bring your own legally obtained game files and keys.
