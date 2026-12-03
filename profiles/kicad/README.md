# KiCad

Cue recognizes directories containing a `.kicad_pro`, `.kicad_sch`, or
`.kicad_pcb` file, including launches from their subdirectories. Explicit
`--cue-profile`, project pins, and saved repository profiles take precedence.
Use `--cue-pick` to open the profile picker and its Advisor.

## Check a design

```sh
cue kicad-check
cue kicad-check "/path/to/board project/main.kicad_pro"
```

With `kicad-cli` on PATH, this runs the KiCad electrical rules check (ERC) and
PCB design rules check (DRC) against matching schematic and PCB filenames.
It prints rule violations and the item descriptions reported by KiCad, such as a
pin, reference designator, net, or track. Missing schematic or PCB files are
reported as skipped. For a directory with multiple project files, pass the
specific file to check.

Checks run on a temporary copy of the project directory so KiCad cannot change
the original design or write its local settings there. Keep relative sheet and
library paths within that directory, or use absolute paths for external libraries. Exit
codes: 0 means no violations in the checks that ran, 1 means errors or warnings
were reported, and 2 means a check could not complete.
