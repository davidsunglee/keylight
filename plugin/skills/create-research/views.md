### Visual structure — show the shape of the code, don't just describe it

Reach for a high-bandwidth visual whenever it conveys structure faster than prose would. Don't rely
solely on bullet lists — mix prose, tables, diagrams, and code. Technical depth and thoroughness
must not be sacrificed for readability — do both.

Pick the views that make each part of the story clearest:

- **Tables** for comparisons, capability matrices, config matrices, and other structured data.

- **Mermaid diagrams** for object graphs, data flows, sequence/control flow, and architectural
  relationships between components.

- **Call-stack tree** for how control actually flows through a service, CLI, worker, or request
  handler today. Show the important calls, not every frame.
  ```text
  handleRequest
    authenticate(token)
    SessionService.load(sessionId)
      sessionStore.fetch(sessionId)
    SessionService.append(event)
      eventStore.write(event)
  ```

- **File tree** for how responsibility is split across files and directories. Format like `tree`
  output so depth is easy to scan; annotate what each file is responsible for.
  ```text
  src/session
  ├── session-service.ts   # loads/appends sessions, owns the write path
  ├── session-store.ts     # Postgres queries behind the service
  └── session-route.ts     # HTTP handler that calls the service
  ```

- **Component tree** for frontend areas — production components, their state/local data, and
  module/package boundaries (the example below is React/TSX; adapt to whatever UI framework the
  codebase uses).
  ```tsx
  <SessionPage> (apps/example/src/routes/session.tsx)
    useSessionData()
    <SessionToolbar>
      <SessionList> (packages/ui)
        useVirtualizer()
  ```

- **Type signatures, endpoint shapes, and data contracts** for the boundaries between components as
  they exist — function signatures, routes, message shapes, or the schema behind a store (use the
  codebase's language).
  ```text
  PUT /api/sessions/:id
    request:  { event: SessionEvent }
    response: { session: Session }
  ```

- **Pseudocode** for complex algorithms or logic — english-y, not a programming language — to show
  how something currently behaves without reproducing the whole function.
  ```text
  on(sessionEvent)
    load session from store
    if session.closed
      reject event
    else
      append event and persist
      return updated session
  ```
