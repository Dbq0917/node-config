# Gray routing configuration acceptance

This directory turns the reported gray-routing incident into executable checks for `node-config` layered loading.

The regression is not a change to `Util.extendDeep()`: node-config's documented array contract replaces an array wholesale. A routing cohort therefore needs a keyed reconciliation step after source layers are loaded. The loader keeps the complete baseline cohort, merges partial overrides by `id`, validates all four required fields on every final provider, and treats an environment exclusion as a routing gate rather than a replacement provider list.

## Contract

- The merged registry always contains exactly the baseline cohort `east`, `north`, and `south`.
- A partial override such as `[{ "id": "east", "weight": 55, "timeoutMs": 250 }]` patches the matching provider and retains its baseline `address`.
- Every final provider has non-empty `id`, positive finite `weight`, positive finite millisecond `timeoutMs`, and a valid HTTP(S) `address`.
- `GRAY_ROUTING_DISABLED_IDS=east` (comma-separated or a JSON array) keeps all three configuration records and removes only `east` from `activeProviders`; `north` and `south` continue to receive weighted traffic.
- Unknown override ids, unknown exclusion ids, duplicate ids, and incomplete records fail loading loudly.

## Run

```sh
npm ci --omit=dev --ignore-scripts
node --test test/32-gray-routing.test.mjs
node task-verify/acceptance.mjs
node task-verify/bench.mjs
```

`acceptance.mjs` reproduces the old array-replacement and missing-address failures, verifies the fixed registry and environment gate, measures fixture loading plus reconciliation, and runs local HTTP providers to check the restored P99 tail budget. `bench.mjs` adds 500 reconciliation cycles and 1,000 routed requests, including a direct uncapped call to a local 1900 ms provider for comparison.

The fixture under `fixtures/gray-config` models the staging layering: `default.json` contains the complete three-provider cohort and `staging.json` contains only the partial east override. `custom-environment-variables.json` maps `GRAY_ROUTING_DISABLED_IDS` through node-config's JSON formatter.
