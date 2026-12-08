# traceroot UI design system

This is the dashboard's actual system, derived from `src/app/globals.css`, `tailwind.config.ts`, and `src/components/ui/`. The tokens are the source of truth; this file explains intent and usage.

## Colour

Tokens are HSL channel triples in `globals.css`, exposed as Tailwind colours in `tailwind.config.ts` (`hsl(var(--token))`). Light values live in `:root`; dark overrides live in `.dark`, and `darkMode` is `class`.

Core surfaces:

- `background` / `foreground`: page canvas and primary text.
- `card` / `card-foreground`: raised content.
- `popover` / `popover-foreground`: menus, selects, dialogs, toasts.
- `muted` / `muted-foreground`: quiet fills and secondary text.
- `secondary` / `secondary-foreground`: secondary controls.
- `accent` / `accent-foreground`: selected sidebar rows and soft highlight fills.
- `border`, `input`, `ring`: hairlines, form borders, focus rings. All borders use `@apply border-border` by default.

Brand and status:

- `primary` / `primary-foreground`: solid teal CTA. `primary-foreground` is a deliberate brand exception to AA for solid controls only.
- `primary-ink`: AA text placed on a primary surface, such as badge or chat text.
- `brand`, `brand-soft`, `brand-border`: teal as text and its soft background/border pair.
- `success`, `warning`, `danger`, `info`, each with `-soft` and `-border`: status text, fill, and border. Use the trio together (`border-*-border bg-*-soft text-*`).
- `destructive` / `destructive-foreground`: destructive actions and errors.

Do not introduce raw hex or Tailwind palette colours for product UI. `src/__tests__/design-tokens.test.ts` enforces WCAG AA (4.5:1) for the documented text pairs and 3:1 for the focus ring in both themes. If you add a semantic token pair, add it to that test.

## Typography

- Sans: Geist through `next/font/google`, variable `--font-geist-sans`, mapped to `font-sans` in `src/app/layout.tsx`.
- Mono: Geist Mono, variable `--font-geist-mono`, mapped to `font-mono`.
- Working sizes: 12px for captions, table headers, badges, and metadata; 13px for body, controls, and table cells; 15px for page and dialog titles. The scale is set in `tailwind.config.ts` so `text-xs` is 12/16 and `text-sm` is 13/20.
- Weights stop at 500: `font-medium` is the emphasis weight; `font-semibold` and `font-bold` are remapped to 500. Do not use 600/700.
- Tables use tabular numerals (`font-variant-numeric: tabular-nums`) and inherit the sans family even inside `.font-mono` cells.

## Space, radius, elevation

- Corner radius is 2px for every control, card, menu, and popover (`borderRadius` maps `sm`, `md`, `lg`, and `DEFAULT` to `2px`). Components spell it `rounded-[2px]` or `rounded`. The switch thumb is the one 1px exception.
- Standard control heights: `h-7` icon and small buttons, `h-8` default buttons/inputs/select triggers, `h-10` large buttons. Page title rows are `h-11`. Table rows are 32px.
- Table cells use 16px left/right gutters on the first and last column, 12px otherwise. `CardHeader` and `CardContent` use `p-6`; the dialog body uses `p-4`.
- Elevation is one soft shadow for overlays: `0 4px 12px rgba(11,16,21,0.08)` on dialog, drawer, dropdown, popover, select, and toast. The switch thumb uses `0 1px 1.5px rgba(11,16,21,0.12)`. Do not invent new shadows.
- Motion is short and functional: dialog transitions use 200ms, panels slide in over 300ms, and state changes use colour/opacity transitions. Respect the existing `animate-slide-in-left` / `animate-slide-in-right` utilities in `globals.css`.

## Iconography

- Primary library is `lucide-react`, imported per icon. Use it for controls, status, and navigation.
- `react-icons/fa` is used sparingly in a few brand or social spots. Prefer lucide unless the mark is brand-specific.
- Common sizes: `h-3 w-3` for inline metadata, `h-3.5 w-3.5` inside small icon buttons, `h-4 w-4` in menus and row actions, `h-8 w-8` for large status illustrations.
- Icons are decorative by default (`aria-hidden`) when adjacent text names the action. Icon-only buttons must carry an accessible name.

## Primitives

Reuse these instead of hand-rolling. All live in `src/components/ui/`.

- `button.tsx`: `Button` with `default`, `destructive`, `outline`, `secondary`, `ghost`, `link` and sizes `sm`, `default`, `lg`, `icon`. `add-button.tsx` is the standard create button.
- `icon-button.tsx`, `copy-button.tsx`, `delete-button.tsx`: icon actions. Copy and delete supply `aria-label` and `title` defaults; pass a contextual label ("Remove member Alice") when the action is not obvious.
- `input.tsx`, `select.tsx`, `checkbox.tsx`, `switch.tsx`, `date-time-picker.tsx`: form controls.
- `dialog.tsx`, `drawer.tsx`, `popover.tsx`, `dropdown-menu.tsx`, `tooltip.tsx`: overlays built on Radix.
- `table.tsx`: `Table`, `THead`, `TRHead`, `TBody`, `TR`, `Th`, `Td`, `TableEmpty`. The `.data-table` class supplies the shared row/header rules.
- `tabs.tsx`: in-page tabs with roving tabindex and arrow keys. Route-based tabs live in settings layouts.
- `badge.tsx`: dense status chips with `default`, `outline`, `foreground`, `success`, `warning`, `danger`, `info`, `accent`.
- `card.tsx`, `expandable-section.tsx`, `resizable.tsx`, `json-view.tsx`, `markdown-view.tsx`.
- `toast.tsx`: `useToast` with `default`, `success`, `warning` tones.
- `loading-state.tsx`: spinner plus label.
- `src/lib/utils.ts` exports `cn` (clsx + tailwind-merge). Every primitive composes classes through it.
- Variants use `class-variance-authority` (`cva`), as in `button.tsx` and `badge.tsx`. Add a variant there rather than branching classes at call sites.

## Patterns

Tooltips and labels on icon buttons:

```tsx
<IconButton
  icon={<Trash2 className="h-4 w-4" />}
  aria-label="Delete detector"
  title="Delete detector"
/>
```

Use `aria-label` for the accessible name and `title` for the hover hint. `CopyButton` and `DeleteIconButton` already fall back to "Copy"/"Delete"; override both with the object being acted on. For richer content, use `TooltipProvider` / `Tooltip` / `TooltipTrigger` / `TooltipContent` and keep the accessible name on the trigger.

Loading: center `LoadingState` inside a fixed-height region, for example `<div className="flex h-64 items-center justify-center"><LoadingState label="Loading traces..." /></div>`. Do not render bare "Loading" text.

Empty: use `TableEmpty` inside a table, or a centered `h-64` block with an icon, a 13px muted message, and a 12px detail (plus an action when the user can resolve it). Traces shows the Getting Started panel instead of an empty table when a project has no data.

Error: inline page errors use `AlertTriangle` at `h-8 w-8 text-destructive/50`, a 13px `text-destructive` message, and a 12px `text-muted-foreground` detail, inside a centered `h-64` block. Transient action failures use `useToast`. Keep errors actionable ("Failed to load dashboards - retry").

Status: use `Badge` with the matching semantic trio. Reserve colour for meaning; neutral metadata stays `muted-foreground` or `outline`.

Tables: compose `Table` primitives and add `.data-table`. Use `col-sticky-end` for row-action columns, and `TableEmpty` for the zero-row state. Selection fills use `accent`; hover fills use `muted`.

Buttons: `AddButton` for create actions, `DeleteIconButton` or `Button variant="destructive"` for deletion, `Button variant="link"` with `text-brand` for inline links. Primary buttons are teal and hover to `foreground`/`background`.

## Brand assets

- `src/components/brand/pixel-art.tsx`: `PixelWordmark`, `PixelField`, `YCBadge`, drawn from `public/images/auth-pixel-*.svg`.
- `public/logo/` and `public/images/`: app logos, wordmarks, favicons, and email art.
- `docs/brand/`: docs-only snapshots (`logo-light.svg`, `footer-wordmark.svg`, `fonts.css`) with provenance in `docs/brand/README.md`. Do not cross-use docs assets in the app or vice versa.
- `docs.json` sets the docs logo and teal primary colour; docs are light-only.

## Rules

- Start from an existing primitive; check `src/components/ui/` before writing markup.
- Use semantic tokens (`bg-muted`, `text-brand`, `border-danger-border`); keep surfaces flat and reserve colour for status.
- Use 12/13/15px and weight 500.
- Keep radius at 2px and use the single overlay shadow token.
- Give every icon-only control an `aria-label` and use `title` for the hover hint.
- Compose classes with `cn()` and express variants with `cva`.
- Add a jsdom Vitest test beside behaviour changes, as `icon-buttons.test.tsx` and `copy-button.test.tsx` do.
