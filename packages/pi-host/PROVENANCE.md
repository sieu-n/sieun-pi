# Provenance of the code pi-host takes from Prime Agent

Prime Agent is MIT licensed, and both sources below carry that license.

## The rlm-heartbeat skill

The `rlm-heartbeat` skill is not copied. It loads from the Prime release the box runs, found by `bundledSkillsDir()` in `pi-family/paths.ts`.
The release `LICENSE` is the same file as `pi-rlm/python/LICENSE` (SHA-256 `b288615fb31dc504623582fb790a28e6d86bc2f5c1396845af555e43386da5a0`).

## The schedule grammar

`src/schedule.ts` ports the schedule parser, the `/heartbeat` argument parser, the heartbeat deferral rule, the `heartbeat_prompt` message and the `rlm_heartbeat` response shape from the `prime-agent` 0.9.8 npm package, `"license": "MIT"`, installed at `legacy/prime/user-history/node_modules/prime-agent`.
`src/scheduler.ts` follows the claim, result and recovery order of the same file's `AgentCronJobStore` and `AgentCronScheduler`, and is new code.

| Source file in `prime-agent/dist` | SHA-256 |
|---|---|
| `core/cron-jobs.js` | `e7996b187f7758116385409976ed7f4c86379c7079c0e1ada63f544c58f8fd0e` |
| `core/messages.js` | `2fe4dde1db9ed66521fdfd71fa58713678c2697edc5cde7eb20b366e15c7d79a` |
