# Detail for five Principles rules

Each section continues the one-line rule of the same name under Principles in `../SKILL.md`. Read the line there first, then the section here before you apply the rule.

## Domain-model rule

Use a state machine for phases or booleans that must stay in sync, a typed model for repeated shape assumptions, a map, registry or discriminated union for branches spread across files, and a reducer or event model for ad hoc state changes. Define the core types and shared scaffold, such as CI, test setup and shared types, before the features that use them, and group a module around one body of domain knowledge, not around steps such as load, validate and save. Keep plain code when its shape is clear, local and unlikely to grow, and reject an abstraction that removes no branch, duplicated rule or invalid state. You skipped this rule when a change adds one more branch to an if/else chain or a second boolean that must stay in sync with the first.

## Boundary rule

Inside, trust those types, skip repeat nil checks, keep business logic in pure functions that the framework shell only calls, and expose domain types instead of wire, storage or framework types. Remove a check on data that is not crossing a boundary right now.

## Build-a-tool rule

Do the first unit by hand, rerun the tool on it and diff the two, and commit the tool when the work outlives the session. To enforce a rule, prefer a type that makes the bad state fail to compile, then a lint rule or banned API that fails CI, then one shared helper, then a runtime check, and delete the instruction once the check exists. You skipped this rule when you cite it and the diff has no script, check, codemod or lint rule.

## Shared-state rule

Two workers that each write their own field into one `state.json` still share it. Serialize with a lockfile, sequential phases, a single-writer actor or a compare-and-swap only when one shared target is a real requirement, and treat "we need a lock" as a sign to recheck the design.

## Idempotent operations rule

On start, reconcile what a prior run left: adopt live work, judge a lock stale by whether its PID still lives, and compare artifacts by content, not creation order. Ask what a second run in a row does and what a rerun does after a crash at each point, and add a reconcile step wherever the answer depends on leftover state.
