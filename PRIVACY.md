# Privacy Notice — Self-Hosted Software

**Status:** This notice describes the self-hosted software in this repository. The repository maintainers do not currently represent this release as an official hosted SaaS offering. If a hosted service is launched, it must have a separate, service-specific privacy notice and data-processing terms.

## Who controls the data

A self-hosted operator controls the infrastructure, database, backups, logs, network egress and retention settings for their deployment. The maintainers do not automatically receive the data stored by an operator's instance. Data may be shared with external providers when the operator enables or invokes the corresponding integration.

## Data the software may process

Depending on enabled features and user actions, an instance may process:

- Account usernames, password hashes, session records and API-token digests.
- LinkedIn OAuth credentials. Access/refresh credentials are encrypted in the database using the configured token-vault key; the key must be stable and protected outside source control.
- LinkedIn member/profile information and content retrieved through enabled official API scopes.
- Local drafts, scheduled-post records, media/document references and publishing-operation metadata.
- User-supplied job, research, outreach, messaging-draft and analytics records.
- MCP OAuth client registrations, authorization codes, access/refresh-token digests and consent/audit metadata.
- Usage, billing and webhook records when billing is explicitly configured.

The software does not implement LinkedIn scraping, browser-cookie authentication to LinkedIn, or automated member-message sending. Local application session cookies are separate from LinkedIn credentials.

## Where data may go

Data is stored in the operator-configured SQLite or PostgreSQL database and the operator's logs/backups. Requests may be sent to:

- LinkedIn's official APIs for the specific enabled and authorized operations.
- User-configured, allowlisted research origins when external research is enabled.
- The configured billing provider when billing is enabled.
- Infrastructure, monitoring or backup providers selected by the operator.

The project does not bundle a first-party analytics/telemetry collection service. Operators remain responsible for their own hosting logs, monitoring and third-party integrations.

## Security controls

The implementation uses password hashing, hashed session/API/MCP OAuth tokens, encrypted LinkedIn token storage, tenant/user ownership checks, authorization gates, bounded inputs, retention controls and security logging. Remote deployments must use HTTPS behind a correctly configured trusted proxy, a persistent token-vault key, PostgreSQL, least-privilege credentials and protected backups.

Never place credentials in source files, committed environment files, logs or public issue reports.

## Retention and deletion

Retention periods are configurable and vary by data class. The implementation defaults and deletion behavior are documented in [03_SECURITY/DATA_PRIVACY.md](03_SECURITY/DATA_PRIVACY.md). Account removal deletes the user's application records, including LinkedIn token-vault data, sessions, API tokens, MCP OAuth grants/codes, pending OAuth state, drafts, jobs, research, outreach and related tenant records. Deletion from the primary database does not automatically remove copies in backups, external providers or infrastructure logs.

There is no general self-service account-deletion UI in this repository. Operators must use an approved administrative workflow and follow their own backup-erasure and legal-retention procedures.

## Operator responsibilities

Operators are responsible for lawful collection and use, user notices/consent, LinkedIn and third-party platform terms, access control, retention configuration, backups, incident response and applicable privacy-law obligations.

This document describes software behavior; it is not a legal opinion or a guarantee of regulatory compliance. Obtain qualified legal review before offering a hosted service.
