---
name: inspecting-managed-skills
description: Use when the user asks about TraceDecay-managed skill proposals, activation, or run evidence. Load this skill before the first tool call.
metadata:
  opencode/slash: "true"
---

# Inspecting managed skills

Managed skills are profile-owned runtime artifacts, distinct from bundled plugin
skills. Inspect the exact skill or run through supported automation tools.
Artifact views verify advertised hashes; filesystem guesses and raw database
rows are not equivalent evidence.

Separate proposal, validation, activation, deployment, and observed use. A
successful generation run does not prove that a host loaded the skill or that it
helped a task. Inspect terminal effects and operator overrides before explaining
an activation decision, and preserve failed or skipped states.

Inspect supported automation state without modifying host files as a side
effect of diagnosis. Current operation schemas define available controls; this
inspection workflow itself is read-only.

**Report:** the skill or run identity and its state at each stage (proposal,
validation, activation, observed use), with the artifact or receipt behind each.
Do not infer use from activation.
