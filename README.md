# pi-pstack

[pstack](https://github.com/cursor/plugins/tree/main/pstack)'s skills ported to the [Pi](https://pi.dev) agent harness. It adds parallel subagents and a live dashboard that shows what every subagent is doing.

It also includes a setup script that installs Pi with the rest of this harness on a new machine.

## Set up a new machine

Windows (PowerShell):

```powershell
git clone https://github.com/Satokaheni/pi-pstack.git
powershell -ExecutionPolicy Bypass -File pi-pstack\setup\install.ps1
```

macOS or Linux:

```sh
git clone https://github.com/Satokaheni/pi-pstack.git
sh pi-pstack/setup/install.sh
```

The script is safe to run again. It installs:

| Piece | What it does |
| --- | --- |
| [Pi](https://pi.dev) | The agent harness. Uses the official installer, which also installs Node.js 22.19+ if it's missing. |
| pi-pstack (this repo) | 58 pstack skills, the `task` subagent tool, `todo`, `ask_user`, and the Chat / Agents dashboard. |
| [pi-tuck](https://www.npmjs.com/package/pi-tuck) 1.18.1 | Compacts long sessions without calling a model. |
| [pi-codegraph](https://www.npmjs.com/package/@henryqw/pi-codegraph) 0.10.0, with the CodeGraph CLI 1.6.7 | A code graph for each worktree, so agents find code without grepping. It asks before it indexes a repo. |
| [agentmemory](https://www.npmjs.com/package/@agentmemory/agentmemory) 0.9.35 | Local memory across sessions. Runs on localhost and needs no API key. |

After the script finishes:

1. Start the agentmemory daemon. It doesn't start on boot: `npx -y @agentmemory/agentmemory@0.9.35`
2. Add a model provider: `pi auth login anthropic --api-key`
3. Open a new terminal and run `pi`.

To get only the pstack package: `pi install git:github.com/Satokaheni/pi-pstack`

## The dashboard

When a subagent starts, a tab bar appears on the top line of Pi:

```
 Chat   Agents  2 running · 1 PR ready · $0.08                       alt+a switch
```

Press `alt+a` or run `/agents` to open the **Agents** tab. It shows each subagent's playbook step, progress bar, model, elapsed time, cost, branch and report headline. A subagent shows **PR ready** with its link once it opens a pull request and finishes. pstack checks the PR with `gh` every minute, so it switches to **PR closed** or **PR merged** when that happens on GitHub. The link is clickable: click it in Pi's default fullscreen mode, or ctrl+click it in regular mode.

| Key | Agents tab |
| --- | --- |
| `↑` `↓` | Select a subagent |
| `enter` | Open its full report |
| `s` | Stop it |
| `c` | Clear finished subagents |
| `esc` or `alt+a` | Back to Chat |

`/dashboard tabs|side|above` changes the layout. `side` is a panel at the top right, and `above` is rows above the input. `PSTACK_DASHBOARD` sets the default layout.

## Cheap test runs

`PSTACK_SUBAGENT_MODEL` pins every subagent to one model, whatever the parent asks for. To try the whole flow for a few cents:

```powershell
$env:PSTACK_SUBAGENT_MODEL = 'anthropic/claude-haiku-4-5:off'
pi --model anthropic/claude-haiku-4-5 --thinking off
```

## More

- [docs/harness/pi.md](docs/harness/pi.md): how pstack's Cursor and Claude Code tools map to Pi.
- [docs/guide](docs/guide/README.md): the pstack guide.
- [docs/PSTACK-README.md](docs/PSTACK-README.md): the original pstack README.

## Credit and license

pstack is by Lauren Tan ([poteto](https://x.com/poteto)) and is MIT licensed. This port keeps that license (see [LICENSE](LICENSE)). The Pi extension in `extensions/pstack` and the setup scripts are additions made for this port.
