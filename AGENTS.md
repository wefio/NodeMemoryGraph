# NMG Agent bootstrap

This entry owns the stable discovery protocol. Keep module inventories, commands,
implementation status, and environment-specific setup at their current owners.

## Find the context for the next action

1. Start with the goal, responsible contract and affected callers. Search for
   that responsibility or behavior as well as its symbols. Follow the
   [development workflow](skills/repo-development/SKILL.md#choose-the-development-path)
   to decide whether the evidence warrants architecture consolidation. Treat
   the first affected file as an entry point and confirm its ownership.
2. Read applicable instructions along the target path and the nearest relevant
   README. Find repository Skills by their names and descriptions; follow the
   development workflow before editing and the specialized workflow when its
   stated condition applies.
3. Read the relevant contract section and the exact code or test involved. Keep
   its definitions, conditions, and exceptions together. Follow a reference when
   it supplies a missing definition, an affected dependency, or an applicable
   obligation; a background link alone is not a requirement to read another file.
4. Stop when ownership, affected callers, the next action and its verification
   are clear. Reopen discovery when new evidence changes any of those.

## Maintain shared knowledge

Use current code and owning documents to establish facts; experiments and past
decisions supply evidence and rationale. Update the existing owner with a behavior
change rather than adding another summary. Preserve unrelated working-tree edits.

Required knowledge must be recoverable from the shared repository or an explicit
shared task reference. Keep required files outside cache and temporary
directories. Local memory, indexes and prior Agent sessions can speed discovery.
