---
name: strata-config
description: "Re-apply the local Strata tweaks that Strata app updates silently revert — large HTTP request bodies (host-server body limit), the vision image-cache trim cap, GPU vision encoding, and conversation-cache min-tokens. Use after any Strata update or reinstall, or when these symptoms return — large multimodal requests failing with body-too-large/413, image-heavy sessions re-encoding every turn, vision encoding falling back to CPU, or conversation-cache eviction SSD churn. Covers locating the active bundle and instance configs, the migration restart flow, verification, skip-if-upstream-fixed rules, and the bundled self-healing CLI launcher (strata-cli.ps1 — portable, regenerates its own bat/config/pi models.json). Also bundles strata-switch.ps1 — a safe official-vs-custom build toggle (auto-fallback to official)."
---

# strata-config — re-apply local Strata tweaks after updates

Strata (the local LLM server app, `%LOCALAPPDATA%\Programs\Strata` + `%LOCALAPPDATA%\Strata`)
self-updates, and **every update silently reverts the local tweaks below**: app-managed source
files get overwritten from fresh bundles, and user instance configs get regenerated (often
under new UUIDs). Your job after any update is to **re-establish the four goals** — not to
blindly replay old edits.

Everything concrete in this file (paths, values, flag names) was observed on Strata
0.1.82/0.1.83 (Dec 2026) and **will drift**. Treat them as "last known anchors": re-derive
the current equivalents from the motivation + grep hints, and skip anything upstream has
fixed natively.

## Two run modes — CLI launcher vs desktop app

This machine runs Strata one of two ways, and **which mode is active changes the
post-update checklist** — settle this before re-applying anything:

- **CLI mode** — `Desktop\strata-cli.bat` launches `Desktop\strata-cli.ps1` (the brain).
  It keeps a stable base + pinned run-config in `%USERPROFILE%\.strata\cli\` (outside the
  app's churny `native-instances`) and on **every launch** self-heals: vision engine →
  current version dir, GPU-vision on, `--conversation-cache-min-tokens 1024`,
  `--conversation-cache-slots 16` + `--conversation-cache-mib 32768` (32 GB parked-K/V RAM
  budget), fixed `api_key`. It serves port `18500` (bound to `$ListenHost`,
  default `0.0.0.0` = LAN-reachable; see "LAN access for VMs" below) and the
  host's pi points at `127.0.0.1:18500`. `$ModelName` near the top of
  the ps1 is the knob for which installed model it serves (it re-derives the base on a
  switch). Effect on the four goals:
  - **#3 GPU vision + #4 min-tokens → automated.** The ps1 re-asserts both into the pinned
    config each run, so after an update do nothing — the next bat run restores them. No
    migration restart is involved (the pinned config is not the app's instance file).
  - **#1 request-body limit → not needed.** CLI `strata.py serve` runs the Python
    `serve/server.py` directly, which has **no** body cap (a 13 MB probe passed on 0.1.83).
    The ~12 MB cap lives in the desktop app's Node host server, which CLI mode never uses.
  - **#2 image-cache cap → still manual.** It's a source patch to `serve/server.py` — the
    same file the CLI server runs. The ps1 never touches it; re-apply after updates (§2).
- **App mode** — the desktop app runs its own Node host (~47831) + runtime, with instance
  configs in `native-instances` that churn under new UUIDs. **All four goals apply** as
  documented below, and #3/#4 config edits need the migration restart.

**After an update, identify the mode first** (a CLI window listening on 18500? the desktop
app running?). In CLI mode the post-update job is usually **only #2**; #3/#4 self-restore on
the next launch and #1 is moot.

### The launcher script (bundled with this skill)

A canonical copy of the CLI brain lives in this skill directory:
**`strata-config/strata-cli.ps1`** (the live working copy is `Desktop\strata-cli.ps1`,
driven by `Desktop\strata-cli.bat`). It is fully self-contained and portable — every path
resolves from `%LOCALAPPDATA%`/`%USERPROFILE%`, and it regenerates the launcher bat itself
if missing. On each run it self-heals the pinned config in `%USERPROFILE%\.strata\cli\`:
vision engine path → current Strata version dir, GPU-vision on,
`--conversation-cache-min-tokens 1024`, `--conversation-cache-slots 16` +
`--conversation-cache-mib 32768`, `parallel` (concurrent-request slots), fixed api_key; it
then re-points pi's `models.json`
at `http://127.0.0.1:18500/v1` and serves in the foreground. Knobs at the top: `$ModelName`
(which installed model to serve — switching it re-derives the base config), `$Parallel`,
`$MinVal`, `$SlotsVal`, `$CacheVal`, `$Port`, `$ListenHost`, `$FixedKey`.

### The build-switch script (bundled with this skill)

**`strata-config/strata-switch.ps1`** safely toggles the single Strata API port (default
`18500`) between the **official** CLI build and a **custom/dev** build — the safety net for
iterating on Strata's source:

- **Dev loop:** edit source → build → deploy the engine to your custom location → run
  `strata-switch.ps1 -ToCustom`. It restarts the custom build on the port; if that build
  **fails to start** (bad compile, geometry/CUDA error, crash-on-load) it **automatically
  falls back to the official build**, so a broken experiment never leaves you server-less.
- **Detection:** finds the current owner of the port via its process tree + engine path,
  stops it, and launches the target.
- **Health check:** waits for the port, then probes `/v1/models` **with the fixed API key**
  and requires a true **200** — a live server answers 401 without the key and a dead engine
  can still 401/500, so the authenticated 200 is what proves the engine is actually serving.
  It polls until `-TimeoutSec` (default 180) before declaring failure and falling back.
- **Knobs at the top:** `$Port`, `$ApiKey`, `$OfficialLauncher` (default
  `%USERPROFILE%\Desktop\strata-cli.ps1`), `$CustomLauncher` (default
  `E:\StrataCustom\strata-cli.ps1` — edit to wherever your custom Strata lives).
- **Flags:** `-ToCustom` / `-ToOfficial` (explicit target), `-DryRun` (print the plan and
  current state, change nothing), `-TimeoutSec` (health-wait budget).
- **Caution:** switching restarts the server, so live inference sessions on that port are
  interrupted while it happens — the switch runs to completion inside the calling tool call
  and the session resumes on the new backend once health returns. Run `-DryRun` first.

### LAN access for VMs

`$ListenHost` defaults to `0.0.0.0`, so the server is reachable from other machines
on the LAN (e.g. the Mint2 VM's pi) at `http://<host LAN IP>:18500/v1` with the same
fixed `apiKey` (`strata123`). The host's own pi keeps using `127.0.0.1`.

- **Firewall:** Windows blocks inbound by default. When `$ListenHost` ≠ `127.0.0.1`
  the ps1 checks for an inbound allow rule named `Strata CLI server (TCP <port>)`:
  created automatically if the ps1 runs elevated, otherwise it prints the one-time
  command to run in an **elevated** PowerShell:
  `netsh advfirewall firewall add rule name="Strata CLI server (TCP 18500)" dir=in action=allow protocol=TCP localport=18500`
- **VM side (e.g. Mint2):** point its pi provider at
  `baseUrl=http://192.168.1.100:18500/v1` (host LAN IP as of Dec 2026 — re-check with
  `ipconfig` / `Get-NetIPAddress` if it drifts, e.g. DHCP renewal), same `apiKey`.
  The launcher prints the LAN URL at startup. Requires the VM to reach the host on
  the LAN (bridged adapter, or NAT with the usual host-gateway setup).
- **Security note:** the fixed key is weak and the bind is all-interfaces — fine for
  a trusted home LAN, but set `$ListenHost = "127.0.0.1"` if the server must not be
  exposed beyond localhost.
- **Gotcha:** `Get-NetFirewallRule` needs elevation just to *read* rules — non-elevated
  it fails (often silently with `-ErrorAction SilentlyContinue` → false "rule missing").
  The ps1 therefore checks via `netsh advfirewall firewall show rule name=...` exit code
  (0 = exists, 1 = not), which works unprivileged.

Gotchas when re-applying or regenerating it:
- Plain `$cfg.foo = ...` **cannot add** a property absent from the parsed JSON — the script
  sets every tweak field via `Add-Member -Force` instead. Keep that pattern.
- New-computer migration: copy just this one .ps1, run it once, and everything else
  (bat, base+pinned configs, pi models.json patch) is rebuilt. No separate installer needed.
- It never touches goal #2 (the `serve/server.py` image-cache source patch) — that stays
  manual, see §2.

## Workflow (after every Strata update)

**First: identify the run mode** (CLI launcher vs desktop app). In CLI mode the checklist
usually shrinks to **just #2** — the ps1 auto-restores #3/#4 on each launch and #1 doesn't
apply. See "Two run modes" above. Then:

1. **Detect the update** — compare `%LOCALAPPDATA%\Strata\components\control\active.json`
   (version) and `%LOCALAPPDATA%\Programs\Strata\control\VERSION` against the state file
   (below). Also re-check on demand whenever any symptom appears.
2. **Per tweak: check current state first** → apply only what's missing → back up before
   editing → verify it took effect.
3. **Config edits need a runtime restart** via the migration flow (section below); the host
   server tweak needs a host/desktop restart instead.
4. **Report** — version patched, per-tweak status (applied / already present /
   skipped-because X), anything that looks different from last time.

## State file

Keep a small JSON state file at `%LOCALAPPDATA%\strata-config\reapply-state.json`
(create the dir). **Never write state into this skill directory** — it's a git checkout.
Record: last applied version, per-tweak status + values + date. Use it to notice what a new
update reverted, keep re-runs idempotent, and report deltas.

## The four goals (motivation first)

### 1. Large HTTP request bodies must get through

**Why:** Strata's Node host server caps request body size (~12 MB last seen). Workflows on
this machine — pi agents talking to Strata, VM clone sessions carrying dozens of images —
send 20–30 MB JSON payloads. At the default cap these fail ("Request body too large" / 413),
which breaks whole sessions, not just one request.

**Goal:** the OpenAI-compatible dispatch path (`/v1/chat/completions`, `/v1/messages`,
`/v1/responses`) accepts bodies up to **≥ 256 MB**.

**Last known location:** `%LOCALAPPDATA%\Programs\Strata\host\server\index.mjs` — the
`nativeGateway` dispatch, a `readBody(req, 12*1024*1024)` call (minified-style file, often
one long line; grep `readBody` near the `/v1/` route strings). This `host/` tree is
app-managed (NOT inside the versioned `components/` bundles) and gets rewritten by desktop
updates — it has been seen reverted twice, so always re-check.

**Apply:** back up the file (timestamped `.bak`), raise the limit constant, restart the host
(restart the Strata desktop app or its node host process).

**Verify:** grep the file for the new limit; send a test request > 12 MB (e.g. payload with
a large base64 image) and expect a normal 2xx, not 413.

### 2. The vision image cache must hold a busy session's images

**Why:** the Python server trims its encoded-image (`.sve`) cache at a small cap (64 entries
last seen). Image-heavy sessions thrash it: every turn re-encodes images (~1 s each on CPU,
~0.15 s on GPU), which pushed steady-state per-turn latency from ~1.6 s to ~19 s. Raising
the cap to **256** fixed this.

**Goal:** the image-cache trim cap is **≥ 256 entries**.

**Last known location:** the **active control bundle's** `serve/server.py` — a trim loop
`while len(self.cache) > 64:` plus its guard `if len(self.cache) <= 64:` (grep `self.cache`).
Bundles live in `%LOCALAPPDATA%\Strata\components\control\<version>\`; the active version is
in `active.json` in that directory. A deployed mirror may exist at
`%LOCALAPPDATA%\Programs\Strata\control` — **determine which copy the running server actually
launched** (running python process command line, or `strata.py runtime status`) and patch
that one; if the mirror is also a launch candidate, keep both consistent and note the drift.

**Apply:** back up (`server.py.bak-<timestamp>`), raise both numbers, restart the runtime.

**Verify:** grep the patched file for the new cap; in an image-heavy session, engine logs
should show no re-encode storms (and possibly a cache-size line at startup).

### 3. Vision encoding should run on the GPU

**Why:** vision encoding defaults to CPU. Encoding a few dozen images on CPU adds ~90 s to
cold start (measured here: 164 s → 73 s once moved to GPU; ~0.15 s/image vs ~1 s). Steady
state is unaffected, so this is a pure win **as long as VRAM allows**.

**Goal:** the current instance's config enables GPU vision — last seen as `vision.gpu: true`
and top-level `ui_vision_device: "gpu"` — **conditional on VRAM headroom**: check
`nvidia-smi` free VRAM first. The vision reader must fit in free VRAM or be handled by the
elastic path; on small quants (e.g. IQ3_XXS) everything fit with GBs to spare, on larger
models the reader may shrink the expert cache. If the model + vision clearly won't fit,
**do not force it** — leave CPU vision, and say so in your report.

**Last known location:** `~\.strata\data\native-instances\<uuid>.json` (one file per
installed model; **UUIDs change across updates/installs — identify the file by its
`model_name`**). The exact enum for `ui_vision_device` may drift; grep the server code for
how it's consumed if `"gpu"` doesn't look right. The app has been seen re-running setup and
**resetting these values** — re-check after every update.

**Apply:** back up, edit the JSON (validate with `python -m json.tool`), restart via the
migration flow.

**Verify:** engine log shows the vision reader on the GPU ("on the GPU" / elastic-reader
lines), fast image encode times, and the expert cache in the expected state for that model
(fits fully in free VRAM, or a deliberate shrink that still leaves the model loaded).

### 4. Don't let the conversation cache park tiny conversations

**Why:** with an auto-sized conversation-cache budget, the engine parks even tiny
conversations as snapshots → eviction churn (observed: ~24 evictions/hr, ~2 GB SSD writes
per turn) with zero reuse benefit. A min-tokens floor prevents parking conversations below
a useful size. Important: the app's auto-add for this flag **does not fire when the budget
is auto-sized** (an ordering bug), so it must be set explicitly.

**Goal:** the instance's engine args (`user_args`) contain
`--conversation-cache-min-tokens 1024` (value may be re-justified against current RAM/cache
headroom; 1024 was chosen here after analysis showed the cache was a no-op at peak).

**Last known location:** same native-instance JSON as #3 — the `user_args` array (alongside
e.g. `--vram-reserve-mib`). If the flag was renamed upstream, grep the engine `--help` /
server code for `min-tokens` / `min_tokens`.

**Apply:** back up, add the two array elements, validate JSON, restart via migration flow.

**Verify:** the engine's `/metrics` endpoint shows `conversation_cache_min_tokens=1024`;
the startup log shows the cache budget re-sized as expected.

## Restart mechanics (as last observed; adapt if the CLI changes)

- Edit the **persistent instance config** (`~\.strata\data\native-instances\*.json`), not
  the app-generated launch mirror (`%LOCALAPPDATA%\Strata\install\strata-<model>.json` —
  the app regenerates that from the instance config).
- Hand-editing the config trips the restart gate
  (`source_config_changed_restart_requires_migration`). The two-step migration flow:
  1. `runtime restart --profile app-1 --plan --allow-source-migration --output json`
     → read `candidate_source_sha256`, `current_owner_id`, `current_instance_id`
  2. `runtime restart --profile app-1 --allow-source-migration --if-source-sha256 <sha>
     --if-owner-id <id> --if-instance-id <id>`
- CLI invocation quirks on this machine: run from the control bundle directory with the
  **bundled interpreter by literal path** (`python/python.exe strata.py ...` — the shell
  safety net blocks variable indirection and one-liner forms), env `PYTHONUTF8=1
  PYTHONNOUSERSITE=1`, unset `PYTHONHOME`/`PYTHONPATH`.
- Tweaks #1 (host server) need a **host/desktop restart**, not a runtime restart; #2–#4
  take effect on the runtime restart above.

## Safety rules

- **Idempotent:** verify current state before every edit; skip what's already in place.
- **Back up** every file before editing (timestamped `.bak` beside the original).
- **Validate** JSON after every config edit.
- **Don't force** a tweak that no longer makes sense — upstream may have fixed the default,
  renamed/removed the flag, or VRAM may be too tight. Skip it and report why.
- **Report** after each run: version, per-tweak outcome, unexpected drift you noticed
  (new paths, new defaults, new gates) — so this skill can be updated.