# Contributing

Contributions are accepted under **AGPL-3.0-only**, the same license as this project.
By submitting a contribution, confirm that you have the right to contribute it under
that license. You retain your copyright; no copyright assignment or separate CLA is
required. Disclose third-party code and its license before including it.

Propose small changes with a concrete problem,
before/after behavior, tests and any compatibility implications. Performance,
maintainability and simplicity take priority over adding frameworks or dependencies.

Run `python scripts/check_public.py` and the synthetic suites with
`.venv/bin/python scripts/test.py`. The two-account integration test must actually run,
not skip. Keep tests independent of real accounts, phones and Google credentials.
Use fictional names, reserved example domains and invented identifiers. Never attach
real chats, QR codes, session files, documents, logs or screenshots containing private data.

Run `npm audit --prefix connector` and `pip-audit -r mcp/requirements.lock -r connector/requirements.lock`
after dependency changes. Do not use a forced dependency downgrade just to silence an
advisory. Explain overrides and test affected behavior. Client-library tests deliberately
detect upstream WhatsApp changes, so a dependency bump is not routine lockfile churn.

Pull requests must preserve explicit send authorization, account boundaries, session
integrity, fail-closed freshness, size limits and deduplication. Never test sends against
production. Do not add a workflow that deploys, sends messages or receives private
credentials. Changes are reviewed and tested before any separate deployment decision.

Before committing, install the local pre-commit hook with
`git config core.hooksPath .githooks` and install Gitleaks. Review staged content yourself;
automated scanners cannot prove that arbitrary prose contains no private information.

## Pull request workflow

1. Choose a task from [ROADMAP.md](ROADMAP.md) or open a proposal using the issue template.
2. Discuss substantial architecture/dependency changes before implementation.
3. Fork and branch from `main`; use a clear branch name and small focused commits.
4. Add meaningful synthetic regression coverage and update installation docs if affected.
5. Update `publication-files.txt` for intentionally added/removed public files.
6. Run tests, secret scans and dependency audits. Submit the PR with the results.
7. Respond to review; the maintainer decides what is merged. A PR never deploys itself.

Use GitHub's private/noreply commit email if you do not want your personal address
in public history. Do not change the sender guards or use real credentials in CI.
Follow [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md). Questions and reviews can be in English
or Spanish. Security reports follow [SECURITY.md](SECURITY.md), not public issues.
