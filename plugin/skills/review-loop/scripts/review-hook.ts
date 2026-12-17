#!/usr/bin/env bun
// The hook a native reviewer's harness runs, with its payload on standard
// input: records what the reviewer's own agent did where its launch says.
// It prints only what its launch's destination answers, the tells a
// supervising host passes into the busy turn, since a harness reads a hook's
// output as context; and it never fails the harness's turn.
import { deliver, HOOK_TARGET_VAR, type HookTarget, observeHook, steeringPoint } from "./native-review";

try {
  const target = JSON.parse(process.env[HOOK_TARGET_VAR] ?? "") as HookTarget;
  const kind = Bun.argv[2] ?? "";
  const payload = JSON.parse(await Bun.stdin.text());
  const answer = deliver(target.destination, observeHook(target, kind, payload), steeringPoint(target, kind, payload));
  if (answer) console.log(answer);
} catch {
  // A hook outside a reviewer launch, or a payload it cannot read, records nothing.
}
