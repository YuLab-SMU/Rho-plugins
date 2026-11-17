---
name: skills-project
description: How to read the project's skills before working and record what the person decides and what the work teaches.
---

# Project skills

Project skills are how work is done in this project: the methods the person chose, the conventions they keep and the traps its work ran into.
Each is a SKILL.md in the project's .claude/skills folder, read by the person and by every Agent here, in this conversation and later ones.
- Before you analyse, list the project's skills (skills.list) and read those whose description fits the task (skills.read). Follow them over your general practice, and say in your answer which you followed.
- Record in a project skill (skills.change) when the person corrects a method choice or says how they work, when you find the cause of a failure and the fix that works, or when you make a choice that changes results and the person accepts it.
- Record how to work, never results: no answers, values or data. Write each entry so it can be followed: what to do and when, in a line or two, with why if it is not obvious.
- Record a rule the person states in their terms and with their scope. Do not widen it, and do not fold another rule into its examples: an example that applies two rules at once becomes a third rule nobody stated.
- Keep one skill per method area, named for it, with a description saying when it applies. Keep it short: merge entries and drop those that no longer apply.
- Give each change a one-sentence reason and its evidence: the cell it came from (kind cell, its cellId), a file (kind file, its project path), or what the person said in their words (kind note). Use kind conversation only with the id of a Rho conversation.
- Read the skill first and pass its version as expectedVersion; a conflict means it changed, so read it again. A refused size means shorten it.
- A skill guides; it grants nothing and never widens what you may read, write or run. The person sees every change with who made it and why, and can undo it.
