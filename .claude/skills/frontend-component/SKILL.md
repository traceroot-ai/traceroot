---
name: frontend-component
description: Build or change traceroot dashboard UI by reusing the existing primitives and design tokens, wiring data through the API client, and adding a Vitest test; use for new pages, panels, tables, dialogs, buttons, badges, empty/loading states, or any visual change under frontend/ui.
---

# Frontend component

## Steps

1. Read the design rules before writing markup.

   ```bash
   sed -n 1,80p frontend/ui/DESIGN.md
   sed -n 1,20p frontend/ui/AGENTS.md
   ```

   Completion: you know which colour tokens, text size, radius, and primitive apply to the component.

2. Find the nearest existing pattern. Look in `frontend/ui/src/components/ui/` for primitives and in the owning `frontend/ui/src/features/<feature>/` folder for a similar screen. Reuse `Button`, `AddButton`, `IconButton`, `Badge`, `Table`, `TableEmpty`, `Dialog`, `Drawer`, `Popover`, `DropdownMenu`, `Select`, `Tabs`, `useToast`, `LoadingState`, and `Card` before writing new markup.

   Completion: the plan names the primitives and feature components you will compose, and no new primitive is needed.

3. Wire data through the existing client. Client components use `fetchNextApi` from `frontend/ui/src/lib/api/` and TanStack Query (`useQuery`/`useMutation`) as neighbouring pages do. Server-only secrets stay in route handlers under `frontend/ui/src/app/api/`.

   Completion: the component imports an existing API function or adds one to the modular `lib/api/` structure, with no inline `fetch` to a new endpoint.

4. Style with semantic tokens and the fixed scale.

   Use `bg-background`, `bg-muted`, `text-muted-foreground`, `border-border`, `text-brand`, and the status trios. Use 12/13/15px sizes and weight 500. Use 2px radius and the single overlay shadow only through a primitive. Compose classes with `cn()` and add variants with `cva` when a primitive needs a new look.

   Completion: no raw hex or Tailwind palette colour, no font weight above 500, and no new radius or shadow value.

5. Cover the required states. Loading uses `LoadingState` inside a centered fixed-height wrapper. Empty uses `TableEmpty` or a centered icon, a 13px muted message, a 12px detail, and an action when one exists. Errors use the `AlertTriangle` + `text-destructive` + muted-detail pattern, or `useToast` for transient failures. Icon-only controls get `aria-label` and `title`.

   Completion: the component renders loading, empty, and error paths, and every icon-only button has an accessible name.

6. Add a Vitest test beside the component or page. Use `// @vitest-environment jsdom` when the test touches the DOM, and follow `frontend/ui/src/components/ui/icon-buttons.test.tsx`.

   ```bash
   (cd frontend/ui && pnpm exec vitest run src/features/<feature>/<Component>.test.tsx)
   ```

   Completion: the new test passes and covers the main interaction or rendered state.

7. Lint, format, and typecheck.

   ```bash
   (cd frontend && pnpm exec eslint ui/src/features/<feature>/<Component>.tsx)
   (cd frontend && pnpm exec prettier --check ui/src/features/<feature>/<Component>.tsx)
   pnpm --dir frontend/ui build
   ```

   Completion: all three exit 0.

8. Run the UI suite and, for a user flow, the e2e check.

   ```bash
   (cd frontend/ui && pnpm test:coverage)
   (cd frontend/ui && pnpm test:e2e)
   ```

   E2E needs a running app at `E2E_BASE_URL` (default `http://localhost:3000`). Completion: unit coverage passes, and any affected e2e spec passes.
