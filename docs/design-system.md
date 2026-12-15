# Dashboard design system

The [dashboard shell](../src/client/components/shell.tsx) owns the header, content width, and gutters. Both the header and page content use `dashboard-container`: a 66 rem maximum width, with 16 px gutters on phones and 24 px from Tailwind's `sm` breakpoint. Pages supply their own labels, data, and actions.

## Summaries forms

[Summaries](../src/client/routes/summaries.tsx) uses `PageHeading` and `SectionHeading` above flat, divided sections. UTC usage shows reservations against the saved limit. Completed, failed, and skipped jobs appear as separate outcome counts. The spending warning stays visible when Recent activity is closed.

[FormField](../src/client/components/ui/form-field.tsx) pairs each label and hint with a native `Input`, `NativeSelect`, or `Textarea`. Use `Switch` for on and off settings. It submits as a checkbox and toggles with Space. Model and limit sit side by side on wider screens and stack on phones. The prompt spans both columns.

The primary `Button` saves. Outline buttons add a domain, cancel a draft, or refresh activity. The link variant edits an existing domain, and `Badge` identifies rule and job states in text. Keep validation next to the submitted form. The inline domain editor focuses the hostname when it opens and returns focus to its action on cancel.

`Collapsible` keeps the activity list, diagnostics, and Refresh out of the default view. Its full-width trigger takes focus with Tab and opens or closes with Enter or Space.

## Tokens

[styles.css](../src/styles.css) extends the Tailwind v4 theme. Use the role utilities instead of hard-coding colors in a route.

| Role | Utilities |
| --- | --- |
| Page and text | `bg-background`, `text-foreground` |
| Raised and floating surfaces | `bg-card`, `bg-popover` |
| Supporting text and secondary surfaces | `text-muted-foreground`, `bg-muted`, `bg-accent` for hover and selection |
| Dividers and field boundaries | `border-border`, `border-input` |
| Focus and primary actions | `ring-ring`, `bg-primary` with `text-primary-foreground`, `text-primary` for links |
| Reading activity | `bg-reading`, `text-reading` |
| Warnings and failures | `text-warning-foreground`, `text-destructive`. Pair the color with a status label. |

Use Tailwind's 4 px spacing scale, its sans-serif defaults, and tabular numbers, which the body already sets. `PageHeading` uses 30 px for the title and 14 px for its description. `SectionHeading` uses 17 px. Use `text-sm` or `text-base` for body copy and `text-supporting` for 13 px notes.

## Components

- Use [PageHeading and SectionHeading](../src/client/components/page-headings.tsx) for plain headings. `PageHeading` takes a title, optional description, and optional action. `SectionHeading` takes a title, optional action, and optional `id` for labeling its enclosing section. Both let actions wrap below the heading.
- Use [Button](../src/client/components/ui/button.tsx) with the default variant for a primary action, `outline` for a secondary control, `ghost` for quiet controls such as Settings, and `destructive` for destructive actions. Use `size="sm"` for compact controls. Use `asChild` to keep link semantics when styling a link as a button.
- Reuse the existing [UI components](../src/client/components/ui) for tables, fields, menus, disclosures, and badges. Keep chart layouts and column priorities in the page that needs them.

## Header behavior

Tab reaches Reader, Overview, then Settings. Enter, Space, or Down Arrow opens Settings. Use the arrow keys to move between Feeds, Summaries, and Access, then Enter to follow a link. Escape closes the menu and returns focus to Settings. Clicking outside or navigating also closes the menu. Links to the current page expose `aria-current="page"`.

The header can wrap when space is tight. The menu aligns to the right and stays within the viewport. It scrolls if the viewport is too short to show all three choices. Sign out remains available below the page content.

## Reader

Reader pairs a scrollable Starred list with a white reading pane. Violet marks the selected Item, while semibold titles distinguish unread Items. On phones, **All starred items** returns to the list. The article keeps the dashboard typeface and uses larger body text on wider screens.

## Responsive tables and statuses

Use the `responsive` variant of [Table](../src/client/components/ui/table.tsx) for Feeds and Access. From the `md` breakpoint, the pages set column widths. Below `md`, rows reflow into two columns. The table keeps one set of cells and preserves the header associations and reading order. Use `mobileLabel` to show column context where the header is not visible.

Feeds puts the name, Folder, and status before timing and error counts. Access puts the name and last observed use before state and action. The inline revoke confirmation spans both columns on phones. Keep timing, status labels, and actions visible at either width.

Both pages take their row spacing from `--table-row-padding` in `Table`. Change that value to adjust the vertical spacing on both pages. Use [StatusText](../src/client/components/ui/badge.tsx) for a plain text status: `muted` for routine states such as Healthy or Revoked, `warning` for Rate limited, and `destructive` for failures and automatic deactivation. Supply a label for every tone.

## Composition example

[Activity](../src/client/routes/reading.tsx) uses `PageHeading` for the title and gives the time-window links to its action slot. The heading controls spacing without knowing that the links update `?days=`.

```tsx
<PageHeading
	title="Activity"
	description={
		<p>
			Read marks synced from your reader, not a measure of reading
			completion
			{range ? ` · ${range} (${data.timezone})` : ""}
		</p>
	}
	action={<WindowControl active={data.days} />}
/>
```

Change the token when its role needs to change everywhere. Change the shared component when all its uses need the same adjustment. If a difference recurs and means something, such as an outline action versus a primary one, give it a named variant instead of repeating utility classes. Keep one-off layout in the page.

## Illustrated Overview heading

Use [OverviewHeading](../src/client/components/overview-heading.tsx) only on Overview. Use `PageHeading` on Activity, Feeds, Feed details, Summaries, and Access.

The browser's local clock selects Daybreak at 05:00, Midday at 11:00, and Nightfall at 18:00. The date changes at midnight. The heading also checks the clock when the tab becomes visible. These changes do not affect polling or reporting windows.

Keep the date, title, polling status, and **Sync now** in HTML over the dark gradient. The decorative SVG crops on phones. Check keyboard focus and text contrast against all three skies when changing the banner.
