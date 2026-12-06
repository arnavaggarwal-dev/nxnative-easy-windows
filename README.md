# nxnative Easy Cloud

Windows and Linux version of the nxnative iPhone IPA build. There is no Xcode and no Mac:
the app does the whole cloud-build routine for you on GitHub's macOS runners.

You give it three locations: **prod.keys**, the **game** folder, and the **DLC** folder (optional).
Then it does what you used to do by hand:

| You used to… | The app now… |
|---|---|
| keep `nxnative-runner` + `nxnative-build` repos, `ipa.yml`, `handheld.txt`, secrets `PROD_KEYS` and `STORAGE_TOKEN` | creates or checks all of it (the private storage repo, the public runner repo, the workflow, both secrets) |
| run `upload-inputs.ps1` | reads the NSP/NSZ/XCI/XCZ headers, finds the title ID, drops other games' files and old updates, splits the files into 1900 MiB parts and uploads them to release `inputs-<title id>` with a `files.tsv`. Parts already uploaded are skipped, and a release you already have (e.g. `inputs`, `inputs-mk8`) is reused when it holds the same files |
| `gh workflow run ipa.yml -f game=… -f release=… -f nxnative=…` | does exactly that. The nxnative commit is the latest on seedds/nxnative, the workflow's pinned one, or a sha you paste. It first checks that `dm/games/<title id>` exists at that commit |
| `gh run list` / `gh run view` | watches the run and shows the current step and elapsed time. A failure shows the failed step and the last log lines |
| `get-ipa.ps1 -Tag ipa-<id> -Dir E:\` | downloads `ipa.part*` with resume, joins them as it goes, checks `ipa.sha256`, saves the `.ipa` |

Handheld mode only, as in your `handheld.txt` (`DM_OPMODE=0`).

## Install

Download from the repository's Releases (built by `.github/workflows/build.yml`):

* **Windows:** `nxnative-Easy-Cloud-windows-x64.zip`. Unzip anywhere (for example `E:\`), run `nxnative-Easy-Cloud.exe`.
* **Linux:** `nxnative-Easy-Cloud-linux-x64.tar.gz`. Extract, run `./nxnative-Easy-Cloud`.

From source instead: `scripts\run.bat` (Windows) or `scripts/run.sh` (Linux, needs `python3-tk`).

The default save folder on Windows is on the first non-system drive (`E:\nxnative-builds`), never `C:` unless you pick it.

## First run

1. **GitHub token.** Click *Create a token on GitHub* (scopes `repo` and `workflow` pre-selected), paste it, *Connect*.
   If you use the GitHub CLI, *Use GitHub CLI login* takes its token. The token is stored in
   `%APPDATA%\nxnative Easy Cloud\config.json` (Linux: `~/.config/nxnative-easy-cloud/`), readable by you only on Linux.
2. Pick **prod.keys**, the **game** folder (or one file) and optionally the **DLC** folder. The app shows what it found.
3. **Build iPhone IPA.** About 90 minutes for Breath of the Wild. You can close the app: reopen it and press
   *Resume last build*. *Download an earlier build…* fetches any finished `ipa-<run id>` again.

Command line (same engine): `nxcloud scan|build|resume|list|download` (`nxcloud build --help`). Token from
`--token`, `GITHUB_TOKEN`, the saved one, or `gh auth token`.

## Safety

* Game files are uploaded only to a **private** repo. If the storage repo turns out to be public the app refuses.
* `prod.keys` goes only into an encrypted GitHub Actions secret; it is never printed or logged.
* An existing `STORAGE_TOKEN` secret you made yourself (for example a narrower token) is not overwritten.
* The token you paste is also saved as `STORAGE_TOKEN` when none exists. For least privilege, create your own
  fine-grained token limited to the storage repo (Contents: read/write) and set that secret once by hand.
* The runner repo is public (free macOS minutes). Only the workflow file and the console output are public.

## What has and has not been tested

Tested here (Linux, 23 automated tests): the whole flow against a simulated GitHub, including the upload layout,
retry after a dropped upload, reuse of an existing release, resume of an interrupted download, a failed
build report, refusal of unprofiled games and public storage, checksum mismatch, and the GUI driven end to end.
The packaged Linux build starts and scans.

**Not tested:** a real GitHub account and real runner, Windows itself, and real game files. Reading title IDs from
real NSP headers follows the file format but was only verified on synthetic files; if a real file is not recognised
the app falls back to the `[0100…]` tag in its name. If a title still is not recognised, put the title ID in the
file name. Please report anything that differs on first use.

## Credits

[seedds/nxnative](https://github.com/seedds/nxnative) is the engine. Game names come from
[nalancer08/nxnative-easy](https://github.com/nalancer08/nxnative-easy) (MIT), whose Mac app this complements.
Bring your own games and keys.
