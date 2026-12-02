# Changelog

## Unreleased

### Added

- `classroom_list_submissions` lists student submissions with attachments. `drive_download_file` saves Drive files such as submitted ZIPs to a local directory.

- `classroom_list_students` reads course participants. `classroom_list_submissions` accepts `includeStudents` to add each student's name and email. Both need the optional read-only roster scopes; run `bun run auth` once to grant them. Other tools work without them.
- Tools carry titles, `readOnlyHint`, `destructiveHint` and `idempotentHint`, declare output schemas and return `structuredContent` next to the text JSON. The server sends instructions on pagination and drafts, declares the logging capability and reports progress for Drive uploads and downloads.
- `bun run auth` honors `GOOGLE_AUTH_BROWSER=chrome-incognito` and `GOOGLE_AUTH_LOGIN_HINT`. `bun run doctor` reports roster scope status and, when `gcloud` is available, the enabled Classroom, Drive and Slides APIs.

### Changed

- The server uses `McpServer.registerTool` with Zod input schemas (`zod` is now a direct dependency). Validation messages for invalid arguments now come from the SDK; invalid arguments are still rejected before authentication or Google calls.

### Breaking changes

- From distributions carrying the 2026-10-24 notice, apply Pengusto Commercial License 1.0 to maintainer-authored extensions and require a separate paid agreement for their use. Preserve the original upstream MIT terms.

- Return bounded `{items, nextPageToken}` pages from list and course-search tools instead of arrays. Clients must follow continuation tokens.
- Default newly created posts to drafts; require explicit `PUBLISHED` for immediate publication.
- Require an explicit update mask for announcement patches.
- Reject unknown arguments and invalid dates, masks, attachment links and uploads before Google API calls.
- Support Node 22 and 24 and Desktop OAuth credentials.
- Remove unavailable administrative/combined-upload tool implementations and live tests with a hard-coded course. Multiple-choice creation is not offered.

### Improvements

- Restore current README badges, add a teaching workflow example and replace the distant scheduling example with an unpublished draft.

- Document the reported “Unknown User” display issue and its possible relation to Google Workspace administrator settings.

- Add read-only `npm run doctor` with redacted setup diagnostics.
- Allow cancelling a scheduled post with a null timestamp.
- Add bug/feature templates and document completed detachment and dependency assessment.

- Add a validated Drive upload tool with a 5 MiB decoded limit.
- Support scheduling changes for announcements as well as assignments and materials.
- Share OAuth scopes and paths; persist refreshed tokens atomically without dropping refresh tokens.
- Update Google API dependencies, use the existing SDK validator, and replace source-slicing tests with MCP transport tests.
- Add CI, security guidance, accurate setup documentation and release readiness checks.

No standalone release or npm publication has been performed. Live write validation remains open. The upstream MIT text and reconstructed attribution are preserved in LICENSES/MIT-upstream.txt and docs/PROVENANCE.md; the root LICENSE describes the commercial terms for maintainer-authored extensions.
