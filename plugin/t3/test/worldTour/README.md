# Tour the whole world

`cli.mjs` walks the installed Bramblewick world file by file, films a short tour and measures it. It runs on macOS and Linux, with a GPU or with software rendering.

What is real: the installed web remote and its WebGL scene, T3's plugin runtime, project workers and storage, the native engine and Git. T3's page shell is reduced to its project list. The repository is only read. Each command runs with a temporary home.

## Prepare

Install the dependencies of this checkout and of the T3 host, install T3's Chromium, and build the engine for this machine. See [verify-bramblewick](../../../../.agents/skills/verify-bramblewick/SKILL.md). Then use the Node version T3 declares.

```sh
tour=plugin/t3/test/worldTour/cli.mjs
node $tour install --t3 "$T3_ROOT" --addon ENGINE.node --install /tmp/tour-install
```

Clone the repository you want to walk. Work in a live checkout changes its streets during the tour.

## Walk every file

```sh
node $tour tour --t3 "$T3_ROOT" --install /tmp/tour-install --repo ~/clones/rspack --out ~/tour --pages 4
node $tour report --repo ~/clones/rspack --out ~/tour
```

The file list comes from Git. The game finds each door: **Find file** for the first file of a stretch, then the right arrow key from door to door. A folder is a gate, not a building, so the walk from the harbour holds Up to the first gate and steps Right past folder gates to a file's door. The tool knows nothing about the layout, so it keeps working when the layout changes. At each door it checks the sign, the address, the building in the scene and that the player stands at it. It opens the door, waits for the room and returns to the same door.

- **Stop and continue.** Press Ctrl-C and run the same command again. Each visit is one line in `NAME-1of1.jsonl`. A record of another revision, plugin or file list is refused.
- **Several machines.** Give each machine `--shard 1/3`, `--shard 2/3` and `--shard 3/3`. Copy the `.jsonl` files into one folder and run `report`. A door that stands elsewhere on another machine is listed under `moved`.
- **`--pages`** sets how many players walk at once in one world. Raise it until the processor is busy.
- **`--foot 0.25`** shows one step in four as an animated walk. The rest use the game's reduced-motion setting, which finishes the same step at once.
- **`--limit` and `--seconds`** end a run early. Stretches are taken from all over the repository in turn.

Each file records how it was reached:

| `how` | Meaning |
| --- | --- |
| `held key` | Walked from the harbour on foot, through the first gates |
| `arrow key` | Walked from the previous door with the right arrow key |
| `arrow key, still motion` | The same key, with reduced motion |
| `find file` | The game's own file search, with reduced motion |

A file that could not be reached records the game's own reason. `shots` holds pictures of each kind of problem.

## Film and measure

```sh
node $tour film --t3 "$T3_ROOT" --install /tmp/tour-install --repo ~/clones/rspack --out ~/tour
node $tour measure --t3 "$T3_ROOT" --install /tmp/tour-install --repo ~/clones/rspack --out ~/tour --runs 5 --agents 0,10,50,200 --projects 1,20,177
```

Each run opens a new page and records the first frame, the first answered click, frames while walking, the processor at rest, street and room times, and memory. Judge smoothness by `drawnPerSecond`, the scenes the game completed. `frameMs` is the browser's own clock and can stay at 60 a second while the world draws once. The file marks itself `quiet: false` when the machine was busy. Do not quote such a timing. Streets and rooms are timed at eight files spread over the repository, or at the ones named with `--files`. Agents and extra projects are synthetic. They stand on the repository's own streets. `requestOnFootMs` ends when any sign of a new request is on screen while walking, and is empty when there was none in 16 seconds. `requestOnMapMs` starts when the map opens. Neither says how long a person takes to notice it.

`--gpu nvidia`, `--gpu metal` and `--gpu software` fail if Chromium picked another renderer.
