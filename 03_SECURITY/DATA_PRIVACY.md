# Data Privacy

## Purpose and Data Minimization

This service provides LinkedIn-related MCP functionality. It should process only information necessary for authentication, requested tool operations, application security, persistence and service operation.

Do not intentionally collect unrelated personal information. LinkedIn-derived content must not be sent to billing or analytics systems.

## Data classes and retention

| Data class | Storage and retention behavior |
|---|---|
| OAuth states | Expired states are deleted; configured default lifetime is 10 minutes. |
| Sessions | Session token values are stored as digests; deleted after their stored expiration timestamp; default session lifetime is 8 hours. |
| API tokens | Token values are stored as digests; revoked tokens are eligible for deletion after the default 24-hour grace period. |
| LinkedIn credentials | Encrypted in the token vault using the configured vault key; disconnect deletes the connected owner's stored token row. |
| Publish operation records | Ended records are deleted after the default 10-minute duplicate-operation window. |
| Audit records | Default retention is 90 days. Audit records are intended to contain actor/action identifiers rather than LinkedIn content. |
| Publish budget records | Orphaned budget records are deleted after the default 24-hour window. |
| Billing records | Billing lifecycle and webhook replay-protection records are excluded from the RetentionSweeper deletion classes. |
| Drafts | User-owned; deleted by the retention sweeper after the configured DRAFT_RETENTION_DAYS horizon (default 90 days) from last edit. |
| Scheduled posts | Durable queue rows; terminal states (published/failed/cancelled) persist for operator inspection; cancelled by disconnect cascade. |
| Jobs + job documents | User-owned job-tracking data (issue #42). Hard-deleted with the job on user delete; exportable by the owner. Not swept by retention: they are the user's own records, removed only by the user's delete/export actions. |
| Research records / fetched pages | Only bounded title+excerpt + provenance are retained (issue #42); fetch is SSRF-guarded, allowlisted and fail-closed by config. |
| Messaging drafts | User-owned local drafts (issue #43); never transmitted anywhere by this system. Swept after the configured MESSAGING_DRAFT_RETENTION_DAYS horizon (default 90d) from creation. |
| Analytics metrics | User-supplied/imported metric records with provenance (issue #43); the system does NOT durably cache live LinkedIn analytics (LinkedIn's Marketing API terms cap member social-activity storage at 48h). User deletion is primary; the retention sweeper bounds storage past the configured METRIC_RETENTION_DAYS horizon (default 90d) from import. |

These defaults are based on the application's RetentionPolicy and configuration. Environment overrides may change applicable retention settings.

## RetentionSweeper

The RetentionSweeper periodically removes expired or obsolete records from supported storage classes. A boot sweep is performed when the periodic sweeper is wired into runtime. Periodic sweeping can be disabled through configuration, although the boot sweep remains enabled in that configuration path.

Sweep logs report deletion counts and data-class names rather than deleted row contents.

## Deletion semantics

- LinkedIn disconnect deletes the tenant's stored LinkedIn token row.
- User account removal atomically deletes the user's associated records, including sessions, API tokens, encrypted LinkedIn token-vault data, MCP OAuth grants and authorization codes, pending LinkedIn OAuth state, drafts, jobs, research, outreach, metrics, scheduled posts, publishing records, billing metadata and audit records.
- Deletion is tenant/user-scoped; tests verify that another tenant's data, including encrypted LinkedIn tokens, remains intact.
- Expired records are deleted according to the retention sweep rules.
- Billing records such as webhook replay-protection records are not automatically deleted by the RetentionSweeper.

Deletion from application storage does not necessarily remove copies retained by external providers, backups, infrastructure logs or other systems outside this application's control.


## Authentication and connected-client tokens

Console session tokens, API tokens and MCP OAuth access/refresh tokens are stored as digests rather than reusable plaintext values. LinkedIn OAuth credentials are encrypted at rest in the token vault. Password reset revokes sessions, API tokens and MCP OAuth grants, deletes pending MCP authorization codes and clears pending LinkedIn OAuth state; it deliberately preserves the user's connected LinkedIn credential. Account removal deletes the encrypted LinkedIn credential and all associated application records.

## Data Security

Credentials are stored through the token-vault implementation. Secrets must not be placed in source code, committed environment files, logs or public issue reports. Access must follow least-privilege principles.

## Disconnect and Account Removal

Disconnect removes stored LinkedIn tokens for the relevant tenant. Account-removal behavior is covered by storage-layer tests. Users should not assume that disconnect is equivalent to deleting every account, billing or external-provider record.

## Privacy Limitations and Legal Review

This document describes the application's implemented storage and retention behavior and its intended handling practices. It is not a legal privacy notice or a guarantee of regulatory compliance.

Before public launch, review applicable privacy laws, LinkedIn contractual requirements, external-provider retention, backups, operational logs and user-facing disclosures with qualified counsel.
