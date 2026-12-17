#!/usr/bin/env bun
// The hook a native reviewer's harness runs, with its payload on standard
// input: records what the reviewer's own agent did where its launch says.
// It prints nothing, since a harness can read a hook's output as context, and
// never fails the harness's turn.
import { deliver, HOOK_TARGET_VAR, type HookTarget, observeHook } from "./native-review";

try {
  const target = JSON.parse(process.env[HOOK_TARGET_VAR] ?? "") as HookTarget;
  const observation = observeHook(target, Bun.argv[2] ?? "", JSON.parse(await Bun.stdin.text()));
  if (observation) deliver(target.destination, observation);
} catch {
  // A hook outside a reviewer launch, or a payload it cannot read, records nothing.
}
