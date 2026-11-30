# The viewer imports nothing from the CLI

Viewer code never imports CLI code, and the CLI reaches the viewer only through `viewer/server`, from its command table and from the module that keeps the background viewer running; Biome enforces both directions. The viewer can then be started, tested and reasoned about on its own, and a definition both need, such as frontmatter splitting, lives in a neutral module or is passed to the viewer rather than imported from the CLI.
