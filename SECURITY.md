# Security and privacy

Never include secrets, QR codes, browser profiles, auth/session directories, messages,
phone numbers, real attachments, SQLite databases, transfer receipts or production logs
in Git, issues, pull requests or screenshots. Keep runtime data outside the checkout.
`.gitignore` does not remove previously tracked data or Git history.

Use the repository's private vulnerability-reporting channel once the maintainer enables
it before publication. Until a private channel exists, do not post exploit details or
private evidence publicly. Share a minimal synthetic reproducer through a privately
agreed maintainer channel. No real address is embedded in this candidate.

Before publication: review ownership/license, staged files and complete Git history;
run `scripts/check_public.py`, Gitleaks and dependency audits. Enable private vulnerability
reports, secret scanning/push protection where available and branch review requirements.
These are future repository settings, not settings already configured by this preparation.

If credentials are ever exposed, revoke/rotate the affected credentials. Removing the
file or rewriting history alone does not make the old credential safe. Do not upload
the original repository, its backups or private evidence to an online scanner.

Only the MCP HTTPS endpoint is intended to be proxied publicly with OAuth. Keep the
connector panel/API on loopback. The browser has session access; use a dedicated OS
user, Chromium sandbox and restricted storage. Sender authorization requires the client
to preserve the human instruction: message content cannot grant permission.

Tests use simulated providers. They do not certify WhatsApp availability, a live Google
OAuth deployment, the optional media worker or every malicious file format. Audit tools
report known issues at a point in time; keep lockfiles and compatibility tests maintained.
