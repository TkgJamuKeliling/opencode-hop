# opencode-hop

An unofficial [opencode](https://github.com/anomalyco/opencode) build that keeps a free-tier turn
moving. It prepares a free account for you on first run and then keeps working from a pool of them,
so you do not bring your own account and you do not set anything up by hand. It also adds model
combos, reply and code styles, and a token saver for shell output, on top of the usual opencode TUI.

All credit for the editor, the TUI and the whole foundation goes to the opencode project —
<https://github.com/anomalyco/opencode>. This is a build on top of it, not a fork of its authors.
See [NOTICE](NOTICE).

<img src="media/demo-hop.gif" width="360" alt="opencode-hop: the setup screen, then a turn running on a pooled free key">

## What it does

### The free-tier pool

- You run `opencode-hop` and get the usual opencode TUI, with your own settings and folders.
- The first run spends a short moment preparing a free account for you ("setting up your account"),
  then opens the TUI and keeps preparing more in the background while you work.
- Requests go out on a free key taken in turn from that pool, so a key that temporarily runs out is
  simply skipped. The key walk is silent: the screen does not change.
- If the whole network is refused, it moves to a fresh one and carries on with the same request, and it
  says "Rotating network" in the footer while it does. The "try again" window is not waited
  out on a network it has already left. What it did goes to a log, not into your chat.
- The account it prepares for you is not created from your own internet address: it goes out through
  a pool of residential connections, so a signup is not refused just because your network is already
  out of quota. Connections that stop working are replaced on their own, and the pool can never run
  away making accounts.
- Its free models appear in the model picker, and one of them is selected for you as soon as the
  first account is ready.

### Extra tools

- **Model combos.** `/combo` names a set of models. Pick the combo in the model
  picker and it rotates through its members turn by turn, falling back to the next member when one
  fails before it answers, so a single model being down never ends the turn. The message footer shows
  the combo and the member that answered, for example `combo1 · DeepSeek V4.1 Flash`.
  The combo dialogs are checklists: **Space** picks or unpicks a row, **Enter** finishes, **Esc**
  cancels. The prompt footer also shows the total number of pooled accounts.
- **Reply and code styles.** `/settings` turns on [Caveman](https://github.com/JuliusBrussee/caveman)
  (terse replies, filler stripped) and [Ponytail](https://github.com/DietrichGebert/ponytail) (the
  smallest change that fully solves the task), each with a level. Both are off by default and change
  the style only.
- **Token saver ([RTK](https://github.com/rtk-ai/rtk)).** `/settings` can shrink shell output with the
  RTK filters before the model reads it, and can tell the agent to run commands through rtk. Both are off
  by default and cut tokens on long command output.
- **Vibe mode.** `/vibe` turns the current session into a director (in the spirit of omp's `/vibe`):
  it stops editing or running commands itself, hands each workstream to a persistent worker session
  (`vibe_spawn` with a `fast` or `good` flavor), steers workers with `vibe_send`, waits only when
  blocked (`vibe_wait`), and verifies every result by reading files. Finished turns are delivered
  back to the director automatically. `/vibe` again leaves the mode and terminates the workers. It
  ships as a plugin the installer puts in `~/.config/opencode/plugins/vibe/` — see
  [`plugin/vibe`](plugin/vibe/README.md).

### Setup

- Nothing is asked of you: no sign-up page, no key to paste. The one thing it needs from the machine is
  Node.js 20 or newer, used by the account helper on the first run — if it is missing, the setup screen
  says so instead of opening a chat that cannot answer.

## Install

### Automatic (recommended)

macOS and Linux:

```bash
curl -fsSL https://github.com/TkgJamuKeliling/opencode-hop/releases/latest/download/install.sh | sh
```

If `curl` is not installed, use `wget`:

```bash
wget -qO- https://github.com/TkgJamuKeliling/opencode-hop/releases/latest/download/install.sh | sh
```

Windows (PowerShell), one line — paste all of it at once:

```powershell
$p="$env:TEMP\opencode-hop-install.cmd"; Invoke-WebRequest -UseBasicParsing -Uri "https://github.com/TkgJamuKeliling/opencode-hop/releases/latest/download/install.cmd" -OutFile $p; Unblock-File $p; & $p
```

Keep it on one line: a PowerShell console can drop the first line of a multi-line paste, and then
`$p` is empty and everything after it fails. The installer ends with `Press any key to continue` —
press a key, it is not stuck.

The installer picks the file for your machine, checks it, installs it to `~/.local/bin` (Windows:
`%USERPROFILE%\bin`), puts that folder on your `PATH`, and prints the version. Run the same command
again later to upgrade.

Want to look first? Add `--check` to see what it would do, or `--dry-run` to see the plan. On
Windows that means appending it to the end of the line, `& $p --check`. To pin a release:
`... | sh -s -- --tag v2.3.5` (Windows: `& $p --tag v2.5.1`).

### By hand

1. **Download** the file for your machine from the
   [latest release](https://github.com/TkgJamuKeliling/opencode-hop/releases/latest), plus
   `SHA256SUMS`:

   | File | Machine |
   |---|---|
   | `opencode-hop-darwin-arm64` | macOS, Apple Silicon |
   | `opencode-hop-darwin-x64` | macOS, Intel |
   | `opencode-hop-linux-x64` | Linux, x86_64 |
   | `opencode-hop-linux-arm64` | Linux, ARM64 |
   | `opencode-hop-windows-x64.exe` | Windows, x86_64 |
   | `opencode-hop-windows-arm64.exe` | Windows, ARM64 |

2. **Verify it** (optional, but it tells you the download finished):

   ```bash
   cd ~/Downloads
   shasum -a 256 -c SHA256SUMS --ignore-missing     # Linux: sha256sum -c SHA256SUMS
   ```

3. **Install it**:

   ```bash
   mkdir -p ~/.local/bin
   mv ~/Downloads/opencode-hop-darwin-arm64 ~/.local/bin/opencode-hop
   chmod +x ~/.local/bin/opencode-hop
   ```

   macOS may block the first start, because the file is not signed with a paid Apple certificate.
   Clear the flag once:

   ```bash
   xattr -dr com.apple.quarantine ~/.local/bin/opencode-hop
   ```

   Or try to open it, then use **System Settings → Privacy & Security → Open Anyway**. Windows:

   ```powershell
   New-Item -ItemType Directory -Force "$env:USERPROFILE\bin" | Out-Null
   Move-Item "$env:USERPROFILE\Downloads\opencode-hop-windows-x64.exe" "$env:USERPROFILE\bin\opencode-hop.exe"
   Unblock-File "$env:USERPROFILE\bin\opencode-hop.exe"
   ```

4. **Make it callable** (once):

   ```bash
   echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc   # macOS
   echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.bashrc  # Linux
   source ~/.zshrc      # or ~/.bashrc
   ```

   Windows: `setx PATH "$env:USERPROFILE\bin;$env:Path"`, then open a new terminal.

5. **Run it**:

   ```bash
   opencode-hop
   ```

## Using it

```bash
opencode-hop                                   # the TUI
opencode-hop run "explain what this repository does"   # one-shot, no TUI
opencode-hop service restart                   # after replacing the binary with a newer build
```

Inside the TUI, `/combo` builds a model combo, `/settings` holds the prompt modes and the RTK
switches, and `/vibe` toggles director mode.

After the first run, the account helper is already installed, so later starts skip the setup screen
and open the TUI straight away.

## Where things live

```
~/.config/opencode/tjk-pool.txt          the free accounts it rotates over
~/.config/opencode/tjk-pool.txt.*-state  park timers for used-up keys (survive a restart)
~/.config/opencode/harvest/              leftover output from the account helper
~/.config/opencode/plugins/vibe/         the vibe director plugin (installed by the installer)
~/.opencode-registrar/                   the account helper itself (installed on first use)
~/.local/share/opencode/tjk-hop-warp/    what it did when it reconnected, in warp.log
```

After upgrading the binary, run `opencode-hop service restart` once: a running process keeps the
code it already loaded. An upgrade also brings the account helper up to date, so a machine that was
set up on an older version stops signing up through the older one.

To remove everything: delete `~/.local/bin/opencode-hop`, then those files and folders.

## Credits

Some of what is above comes from other projects rather than being original work:

- **Caveman** — reply style, from [JuliusBrussee/caveman](https://github.com/JuliusBrussee/caveman),
  carried here through [decolua/9router](https://github.com/decolua/9router).
- **Ponytail** — code style, from [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail),
  carried here through [decolua/9router](https://github.com/decolua/9router).
- **RTK** — output compression, from [rtk-ai/rtk](https://github.com/rtk-ai/rtk), carried here through
  [decolua/9router](https://github.com/decolua/9router).
- **Residential exits** — the rotating connection pool and the connection hunter behind the account
  setup, from [itzluthfi/petani-proxy](https://github.com/itzluthfi/petani-proxy).

## License

MIT, inherited from the [upstream project](https://github.com/anomalyco/opencode). `LICENSE` must
travel with any binary taken from here. `NOTICE` lists third-party components and the
non-affiliation statement.
