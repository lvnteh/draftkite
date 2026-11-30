# Docs application plans

**Status audited: 2026-11-30.** These plans belong to the separate GitHub-backed
Docs application. They are excluded from the [Draftkite roadmap](../../superpowers/plans/README.md).

| Plan | Status | Evidence / remaining scope |
| --- | --- | --- |
| [GitHub docs and annotations](2026-10-06-github-docs-annotations.md) | Implemented; architecture evolved | Initial reader, routes, annotations, SDK, and local reload shipped. The repo-switcher work later replaced local-clone reading with GitHub API access. |
| [Docs repo switcher](2026-10-06-docs-repo-switcher.md) | Implemented | Registry, GitHub API reader, org-scoped routes, and add/remove/switch UI exist (`74d9d13`, `2d734bb`, `e0ed58f`, `e13c88f`). |
| [Per-user GitHub OAuth](2026-10-06-future-per-user-github-oauth.md) | Planned — deferred | The current Docs implementation still uses configured server-side GitHub credentials. Per-user linking and token storage are not implemented. |

Original design specifications remain under `docs/superpowers/specs/`. These
documents retain their historical task checkboxes; the dated status notes take
precedence. No Docs implementation work was performed by the plan cleanup.
