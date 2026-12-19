Once this design is implemented, which of the files that it adds or changes will be longer than 1,000 lines?

1. Measure each file that exists today, tests included. Estimate the rest, and mark which figures are estimates. Count an estimate within 50 lines of the limit as over it.
2. `bun run check` fails a `.ts` or `.js` file over 1,000 lines, so each of those must be split. Split it where it holds separate responsibilities, and name each new file and what it holds.
3. For any other long file, recommend whether to split it.
4. Mark each split that moves code without changing a line, so the outline can plan it as a move-only commit.
5. Add it to the Program Design as the File layout view in views.md.
