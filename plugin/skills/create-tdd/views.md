## Program Design views

Be concrete but selective. Include only the views that clarify this design. Do not add every view just to satisfy a checklist.

**Call-stack tree** - for backend services, CLIs, daemons, workers, or any orchestration / control-flow change. Show the important calls, not every frame.
```text
entrypoint
  runCommand
    handleCreateResource
      ResourceClient.create(input)
        POST /resources
      renderResult
```
Use `diff` syntax only when it highlights changed/added/removed calls; if most of the snippet is net-new, plain `text` is clearer.
```diff
 entrypoint
   runCommand
+    handleCreateResource
-    legacyCreateFlow
```

**Frontend component tree** - UI changes. Show production components, hooks, local data, state and action changes, and module/package boundaries (the example below is React/TSX - adapt to whatever UI framework the codebase uses).
```tsx
<ResourcePage> (apps/example/src/routes/resource.tsx)
  useResourceActions()
  <ResourceToolbar>
    <CreateResourceDialog> (packages/ui)
      useFormState()
```
Use `diff` syntax only when it highlights changed, added or removed components, hooks, props or state. If most of the tree is new, use plain `tsx` or `text`.
```diff
 <ResourcePage> (apps/example/src/routes/resource.tsx)
   useResourceActions()
+  useOptimisticResourceState()
   <ResourceToolbar>
+    <CreateResourceDialog> (packages/ui)
```

**File-tree diff** - broad refactors or when file responsibility is a design decision. Format like `tree` output so depth is easy to scan. Use `diff` to highlight changed, added or removed files and plain `text` when most of the tree is new. Keep it high-level. Exhaustive file changes belong in the structure outline and plan.
```diff
 src
 └── resource
+    ├── resource-client.ext      # NEW - wraps API contract calls
~    └── resource-route.ext       # MODIFIED - wires create action into UI
```

**File layout** - what the file-layout gate found, under the header `#### File layout`, with nothing after it. A file-tree diff showing every long file and every file resulting from a split. Give each existing file's measured size and each file's estimated final size. Mark a split that moves code without changing a line "moved unchanged from" its source file, and a long file that stays whole "left alone" with the reason. Omit the section when the gate found no long file.
```diff
 src/resource
~├── resource-store.ext          1,840 → about 1,150 lines
+├── resource-store-query.ext    about 700 lines, moved unchanged from resource-store.ext
 └── resource-route.ext          1,620 lines, left alone: this design adds about 10
```

**Dependency-injection map** - the seams and injected dependencies that matter, grouped by the object/workflow that receives them. Explain what each dependency lets the code do; avoid raw constructor dumps.
```text
createResourceWorkflow
  receives resourceStore    -> persists resources
  receives eventPublisher   -> emits resource-created events after commit
  receives clock            -> makes timestamps deterministic

ResourcePage
  receives createResource   -> UI does not know transport details
  receives queryClient      -> updates cached resource list after success
```

**Internal method signatures** for key new functions not captured in system design (use the codebase's language):
```
resolveTarget(items: Item[], cursor: Cursor) -> ItemId | null
```

**Pseudocode** for complex algorithms or logic - english-y, not a programming language:
```text
on(artifactSave)
  if artifact.unchanged(oldHash)
    return cached permalink
  else
    objectStore.upload(artifact.content)
    update local cache with new hash and permalink
    return fresh permalink
```
