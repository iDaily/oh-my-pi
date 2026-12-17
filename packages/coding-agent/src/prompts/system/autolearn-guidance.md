## Auto-Learn (experimental)

`manage_skill`: build reusable managed-skill library.
Managed skills: `SKILL.md` in isolated `~/.omp/agent/managed-skills`; surfaced in future sessions like other skills.

For a procedure worth codifying—setup sequence, debugging recipe, project-specific workflow—use `manage_skill`. `create` records a candidate: pass `trigger` (when it applies, no paths, ids, or numbers) and `steps` (the verb skeleton, at least two). The first sighting writes no skill. A later session with the same trigger and skeleton promotes it. `update` and `delete` apply to a skill that already exists.
Isolation: managed skills ONLY writable skills. NEVER edit user-authored skills in `~/.omp/agent/skills` or `.omp/skills`.
Capture sparingly, specifically: skip one-off fixes; prefer enhancing an existing managed skill to creating a near-duplicate.
