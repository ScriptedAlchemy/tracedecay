---
description: Find unused functions and exports with TraceDecay, confirm them, and remove them safely.
argument-hint: "[file or directory]"
---

# Clean dead code

Interpret `$ARGUMENTS` as a file or directory. If absent, review the whole checkout.

1. Call `tracedecay_project_code` with `{"operation":"dead-code","limit":200}`. For
   one file, add its `filePath`. The results are review hints. For a directory,
   keep the hints below it.
   When `coverage.resultLimitReached` is true, there are more. Ask again for one
   file after another with its `filePath`.
2. Read `coverage.limitations` for the files whose exports were not reviewed and
   the imports that kept exports out of the answer.
3. Before removing anything, grep for the name and check dynamic loading, generated
   code, configuration and public exports. An empty caller list is not enough.
4. Remove the confirmed code, then run the project's build and relevant tests.

Report what you removed, the hints you rejected and why, and the checks that ran.
