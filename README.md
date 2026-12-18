# pi-ext

Pi agent package for this machine: skills + extensions. One package, multiple
resources (conventional `skills/<name>/` and `extensions/` layouts — pi
auto-discovers each directory).

| Skill | What it does |
|---|---|
| `pi-supervisor` | Spawn a second pi agent as an RPC child for long autonomous tasks; supervision ladder (steer → rewind → fork) via `guard.mjs`; context-overflow detection with distill-and-relaunch pivot (v0.6.0). |
| `bughunt` | Structured methodology for hard bugs — differential reproduction, stage-by-stage ground-truth diffing, broken baseline + per-fix regression proofs, machine-checkable acceptance, verified-facts ledger — executed as supervised fresh-session runs via pi-supervisor. |
| `vpn-control` | Turn the AmneziaVPN desktop app on/off, check status, switch the active server (UI Automation, windowless). |
| `yt-download` | Download YouTube videos via yt-dlp: quality tiers (360p–best), exported cookies, bgutil PO tokens. |
| `screen-rec` | Record the Windows screen to video — full screen (ffmpeg gdigrab) or a single specific window (ffmpeg gfxcapture / Windows.Graphics.Capture), kill-proof .ts → clean .mp4 — and capture window stills without touching the foreground (PrintWindow; gfxcapture single-frame for GPU/DComp windows; foreground fallback for minimized). Window recording preflights the target and refuses minimized windows (gfxcapture hangs with zero frames on them). |
| `pi-vm` | Run and drive the VMs on this Windows host, headless — VirtualBox 7.1.4 lab (E:\VMBox: create/configure/boot-from-ISO/console-input/file-relay/screenshot-verify/host-side VDI editing, TinyCore Pure64) and VMware Workstation 26.0.1 lab (E:\VMWare: VBox→VMware conversion, hand-authored .vmx, vmrun guest ops, NAT networking, AmneziaVPN coexistence), plus post-mortem diagnosis. |
| `strata-config` | Re-apply the local Strata tweaks that app updates silently revert — host-server request-body limit, vision image-cache cap, GPU vision encoding, conversation-cache min-tokens. Motivation-first procedure (paths/values are drifting anchors): update detection, instance-config location by model, migration restart flow, verification per tweak, skip-if-upstream-fixed rules. Use after any Strata update or when 413/body-too-large, vision-fell-back-to-CPU, image re-encode storms, or cache-eviction SSD churn appear. |

## Extensions

| Extension | What it does |
|---|---|
| `msg-guard` | Mitigates the Qwen "user resent the message" hallucination: on every tool continuation for Qwen models, persists a state anchor quoting the last real user message (with arrival time + elapsed age) and stating nothing new has been typed since. Delivered as a user-role message at a pinned, immutable position in the session — cache-safe (each payload stays a strict prefix of the next, so the prefix cache keeps hitting). No provider compat flag required. Successor of the removed `qwen-repeat-guard`; see the file header for the verified failure analysis — including why the earlier system-role flip was dropped (billion-context-pi's forced-prompt projection discards mid-conversation system messages). |

## Install

```sh
pi install git:github.com/Foxclip/pi-ext@v0.6.0
```

or add the pin `git:github.com/Foxclip/pi-ext@v0.6.0` to `packages` in
`~/.pi/agent/settings.json` (takes effect at the next session start).

## Notes

- Machine-specific (Windows + the AmneziaVPN GUI app; cookies/PO paths in the
  skill docs point at this machine's locations).
- VPN skill exit codes: `0` ok, `1` step failed, `2` app not running.
- `pi-supervisor` scripts need Node >= 22.19.
