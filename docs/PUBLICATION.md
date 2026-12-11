# Publication checklist

The owner authorized public publication as `VPN-saujc/whatsapp-connector-mcp`
under AGPLv3 on 2026-12-11. Apply and verify the settings below during publication;
do not infer they have been applied from this checklist alone.

Only this repository is a publication candidate. Do not add its parent workspace,
private export scripts, evidence, production backups or older repositories.

1. AGPLv3 selected by the owner: **AGPL-3.0-only**. Preserve LICENSE.txt and NOTICE.md;
   verify third-party notices when distributing dependencies.
2. Owner confirmed: `VPN-saujc`. Approved name: `whatsapp-connector-mcp`.
   Description: "Self-hosted WhatsApp connector and MCP tools with separate accounts,
   explicit messaging, privacy checks and synthetic tests."
3. Review `git diff --cached`, `git ls-files` and `publication-files.txt`.
4. Run `python3 scripts/check_public.py --staged` plus Gitleaks on the tree and full
   history. Review any newly introduced commit metadata for unwanted identities.
5. Install from lockfiles and run all synthetic tests in an isolated environment.
6. Repeat dependency audits immediately before upload. Review optional worker dependencies
   separately if enabling that feature.
7. Configure private security reporting and branch review settings after creating the
   repository. Never add production credentials to CI. The included workflow only tests
   and audits; it has no deployment, messaging or publishing action.
8. Publish only the reviewed allowlist. No publication step may modify production,
   transfer private credentials or include runtime state.

## Repository setup

- Enable Issues and use the included bug, feature and question templates.
- Enable private vulnerability reporting before accepting security reports.
- Enable dependency alerts and secret scanning/push protection where available.
- Protect `main`: require pull requests, the `check` CI job and resolved review threads;
  block force pushes/deletions. Do not require an approval from a nonexistent second
  maintainer, which would prevent a sole maintainer from updating the project.
- Require explicit approval before running workflows from outside contributors.
  Keep workflow permissions read-only and never give forks production secrets.
- Keep automatic merges and deployment disabled. CODEOWNERS names the maintainer;
  additional maintainers are added only by the owner's explicit decision.
- Open small tasks from ROADMAP.md with appropriate labels after reviewing their scope.
- Verify the hosted CI job, license detection and security reporting link. Settings
  listed here are a plan, not a claim they have already been applied on GitHub.

`publication-files.txt` is a reviewed allowlist. Adding a public source/documentation file
requires updating it deliberately. `scripts/check_public.py --staged` checks the bytes in
the Git index, not just the working copy, and rejects private filenames/symlinks/binaries.
The pre-commit hook also requires Gitleaks. The future CI checks tracked files/history.

The candidate starts with a new local Git repository and no inherited history. Keep
that separation: do not merge an old private repository's history into it.
