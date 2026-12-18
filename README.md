<div align="center">

<h1>OMP Floorplan</h1>

**Interactive architecture maps for your OMP worktrees.**

[![OMP](https://img.shields.io/badge/OMP-tested_on_19.7.1-37d4a7?style=for-the-badge)](https://github.com/can1357/oh-my-pi)
[![Floorplan](https://img.shields.io/badge/Floorplan-0.11.0-blueviolet?style=for-the-badge)](https://github.com/haydenschmitty/floorplan)
[![Node.js](https://img.shields.io/badge/Node.js-18%2B-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)](https://nodejs.org)

[How it works](#how-it-works) • [Install](#install) • [Quick start](#quick-start) • [Commands](#commands) • [Safety](#safety-model)

</div>

OMP Floorplan wraps [Floorplan](https://github.com/haydenschmitty/floorplan) in one manual OMP command. Start with a worktree-wide map, drill into files and flows, and review changes to the architecture before accepting them. The map is a static interactive HTML file you can open in Orca or a browser. No Claude Code, Codex CLI, or preview server required.

## How it works

<details>
<summary>Architecture diagram</summary>

```mermaid
flowchart LR
  Repo[Git worktree] --> Scan[Floorplan scan]
  Scan --> Draft[OMP scouts and drafter]
  Draft --> Review[Proposal and optional HTML preview]
  Review -->|Confirm Apply| Seed[Accepted architecture]
  Seed --> Build[Local Floorplan build]
  Scan --> Build
  Build --> Map[Interactive HTML map]
```

</details>

- **Draft** runs two read-only `@smol` scouts by default, then uses the active OMP model to write a proposal. A focus adds detail to a flow without narrowing the map to that flow. OMP shows progress, token usage and estimated cost when available; **Esc** cancels an active draft.
- **Apply** requires review and confirmation. The proposal and its preview stay separate from the accepted map until then.
- **Refresh** rescans and rebuilds without a model. It flags changes for review but does not redesign the architecture. Run another draft when the subsystem boundaries or flows need changing. Nothing updates in the background.

## Install

Requires [OMP](https://github.com/can1357/oh-my-pi) (tested with 19.7.1), Git, and Node.js 18+ on `PATH`. For model drafts, configure a tool-capable active OMP model and `@smol` (or pass `--no-scout`).

Install the pinned upstream Floorplan checkout once. The generated viewer integration is tested against this exact revision:

```bash
floorplan_home="${XDG_DATA_HOME:-$HOME/.local/share}/floorplan/0.11.0"
git clone https://github.com/haydenschmitty/floorplan.git "$floorplan_home"
git -C "$floorplan_home" checkout --detach 94f81b463b7617e06d873ac71323ce71644c8399
omp plugin install github:Shadorain/omp-floorplan
```

Restart OMP. If the exact Floorplan checkout is already installed, skip the clone and checkout.

<details>
<summary>Install from a checkout instead</summary>

```bash
git clone https://github.com/Shadorain/omp-floorplan.git
cd omp-floorplan
omp plugin link .
```

Install upstream Floorplan as above and restart OMP. Use either the linked checkout or the GitHub plugin, not both.

</details>

## Quick start

1. Open OMP in the Git worktree you want to map, then run `/floorplan draft --map`. No prompt required. To emphasize a flow, try `/floorplan draft --map Trace how an API request reaches storage`.
2. Open the printed HTML path, or get it again with `/floorplan preview --draft`. In Orca, choose **Open Preview to the Side** on the HTML file.
3. Inspect the proposal and its citations with `/floorplan review`, then run `/floorplan apply` and confirm. Open the accepted map with `/floorplan preview`.
4. After code changes, run `/floorplan refresh` to update the accepted map without spending model tokens.

For a cheaper first pass, use a cheaper active model and `/floorplan draft --map --no-scout`. It still drafts a worktree-wide map; `--no-scout` skips the scouts, not the model or the full repository scope.

## Commands

Subcommands and flags autocomplete in OMP. Only commands labeled **(Model)** invoke a model.

| Command | What it does |
|---|---|
| `draft [--map] [--no-scout] [focus]` | **(Model)** Propose a map; `--map` builds a separate HTML preview. |
| `draft-apply [--map] [--no-scout] [focus]` | **(Model)** Draft, show the diff and prompt to apply if the proposal can be accepted. |
| `review` | Show the pending proposal, its citations and anything blocking Apply. |
| `apply` | Confirm and build the proposal reviewed in this OMP session. |
| `discard` | Remove the pending proposal and its preview; keep the accepted map. |
| `preview [--draft]` | Print the path to the accepted or draft HTML map. |
| `build` | Rebuild from the accepted or hand-written architecture seed. |
| `refresh` | Update an existing map and flag changes. |
| `status`, `help` | Show map state or command usage. |

Prefix each command with `/floorplan`.

## Safety model

- Map state is local to each worktree under `floorplan/`, including the accepted `architecture.json`, generated HTML and draft cache. The extension ignores its output in Git and refuses to write over tracked Floorplan files.
- Drafting sends selected source excerpts and scan context to your configured models. Sensitive paths are excluded from the excerpt tool and recognized secrets are masked. Only draft repositories you are allowed to send to those providers.
- If evidence changes or a citation was never fully read, the draft remains available for inspection but cannot be applied. Canceling a draft leaves the accepted map unchanged.
- The upstream install is not modified. OMP Floorplan adapts the generated HTML to remove unavailable model controls while retaining ordinary map navigation.

## Development

Install the pinned Floorplan checkout above, then run `bun test floorplan.test.ts` with [Bun](https://bun.sh) in this repository. The tests use temporary worktrees and do not call a model.

## Credits

Built for [oh-my-pi](https://github.com/can1357/oh-my-pi) and based on [Floorplan by Hayden Smith](https://github.com/haydenschmitty/floorplan). The [upstream demo](https://haydenschmitty.github.io/floorplan-demo/) shows the original map viewer.
