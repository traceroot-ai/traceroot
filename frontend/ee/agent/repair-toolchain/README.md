# Repair toolchain and harness

The agent runs the TraceRoot repair harness on the host with this toolchain. It is a separate npm project, outside the pnpm workspace, installed with `npm ci` from its own `package-lock.json`. The host runner looks for it at `/app/repair-toolchain` unless it is given another folder (`DEFAULT_TOOLCHAIN_DIR` in `src/repair/harness-allowlist.ts`).

| Package                   | Version |
| ------------------------- | ------- |
| `traceroot-cli`           | 0.10.0  |
| `@traceroot-ai/traceroot` | 0.8.3   |
| `tsx`                     | 4.21.0  |

The versions are exact, and `src/repair/harness-allowlist.ts` checks them, and the lockfile's SHA-256 (`TOOLCHAIN_LOCKFILE_SHA256`), before every run. Changing one is a recipe-version change: repositories re-pin and regenerate their reviewed baseline.

## Harness versions

`harness/repair-harness-v<N>.eval.ts` is immutable once released. A change is a new version with a new file and SHA-256, added to `HARNESS_ALLOWLIST` in `src/repair/harness-allowlist.ts`. The digest is taken over the committed (git blob) bytes.

| Version | File                                | SHA-256                                                            |
| ------- | ----------------------------------- | ------------------------------------------------------------------ |
| 1       | `harness/repair-harness-v1.eval.ts` | `d036a8fc260f3395dc3060e30231607dc02675752b257f12469639af2f423260` |

### Canonical download

Each version will be published as a raw file at a release tag of this repository, `repair-harness-v<N>`. Until a version's tag exists, its reference is the committed file in this folder and the SHA-256 above. Once the tag is published:

```sh
curl -fsSLo repair-harness-v1.eval.ts \
  https://raw.githubusercontent.com/traceroot-ai/traceroot/repair-harness-v1/frontend/ee/agent/repair-toolchain/harness/repair-harness-v1.eval.ts
echo "d036a8fc260f3395dc3060e30231607dc02675752b257f12469639af2f423260  repair-harness-v1.eval.ts" | sha256sum -c -
```

Commit the file byte-for-byte. TraceRoot refuses a copy whose digest is not on the allowlist.

## Modes

The harness has no default transport. `TRACEROOT_REPAIR_MODE` must be set:

- `local` runs the adapter as `node <TRACEROOT_REPAIR_ENTRY> <input-file>` (customer CI).
- `bridge` hands each case to the TraceRoot host through request and response files in `TRACEROOT_REPAIR_BRIDGE_DIR`. It never falls back to `local`.

`TRACEROOT_REPAIR_CASES` names the JSONL cases file (`{"id", "input", "expected"}` per line). Only `input` reaches the adapter.

A number outside ±(2^53 − 1), or too small for a double, is refused wherever it appears: in a case, the run stops; in the adapter's output, the case is an error. Write such values, such as 64-bit ids, as strings. A case string must also be valid Unicode: an unpaired surrogate (such as `"\ud800"`) stops the run.

The cases form an SDK dataset, so a run records a revision (`rev_<16 hex>`) computed from their ids, inputs and expected values. The same cases in another order keep it, and any change to a case gives another, so two runs can be compared by it.

In customer CI, the gate job must also set `TSX_TSCONFIG_PATH: /dev/null`, an empty TypeScript config. Otherwise `tsx` applies the repository's root `tsconfig.json` to the harness's own imports, and one whose `baseUrl` or `paths` reaches a source folder lets a pull request add a file that replaces the SDK, and with it the scores. The harness doesn't pass the variable to the adapter, so an adapter that runs the repository's own TypeScript keeps its path aliases.

## Host runs

The host runs `node node_modules/traceroot-cli/bin/traceroot.mjs evals run <harness> --json` with:

- no `--upload`;
- a fresh working folder holding only the cases file;
- `TSX_TSCONFIG_PATH` set to `tsconfig.harness.json`;
- an explicit, minimal environment.
