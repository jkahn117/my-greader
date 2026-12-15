Now: Verify daily cleanup and 30-day polling history in [#117](https://github.com/jkahn117/my-greader/issues/117). After deployment, check that the Cycle Run backlog drains.

- Investigate missing saves from Current using the `edit-tag` request logs added in [#122](https://github.com/jkahn117/my-greader/pull/122). Compare `saveRequested`, `requestedCount`, and `changedCount` with what appears in Reader.
- Extend the default Reader beyond starred Items. Browse Streams by Folder or Feed, filter unread Items, and sync star changes back to native clients.
- Add focus mode and reading preferences for typeface, text size, and line spacing.
- Add keyboard shortcuts for moving between Items, starring, and toggling focus mode.
