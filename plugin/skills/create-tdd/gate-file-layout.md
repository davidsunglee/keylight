Once this design is implemented, which of the files that it adds or changes will be longer than 1,500 lines?

1. Measure each file that exists today, tests included. Estimate the rest, and mark which figures are estimates.
2. For each long file, recommend whether to split it. 1,500 lines is a signal to look, not a rule. Split a file where it holds separate responsibilities, and name each new file and what it holds.
3. Leave a long file alone when this design barely changes it, and say so.
4. Mark each split that moves code without changing a line, so the outline can plan it as a move-only commit.
5. Add it to the Program Design as the File layout view in views.md.
