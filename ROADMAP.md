# Collaboration roadmap

Small, reviewable improvements are the first priority. These are proposed tasks, not
release commitments. Discuss larger changes before implementing them.

| Task | Good starting point | Acceptance criteria |
|---|---|---|
| Fresh Linux installation guide | Documentation / first contribution | Reproduce setup with empty state; document prerequisites and errors, with no real QR, keys or contacts in evidence. |
| Spanish/English user-facing wording | Documentation and accessibility | Improve error explanations and keyboard labels without weakening safety or revealing private content. |
| Synthetic memory benchmark | Performance | Fixed workload, comparable before/after heap/RSS measurements, bounded duration and no live sessions. Explain sampling limitations. |
| Better dependency-update coverage | Tests | Reproduce upstream interface changes with fixtures; preserve media send IDs, group permissions and idempotency. |
| Optional worker installation recipe | Packaging | Pin and audit worker dependencies; document offline model preparation and verify synthetic preview/transcription in isolation. |

Not planned without discussion: switching WhatsApp libraries, adding databases/frameworks,
automatic messaging, bulk sends, weakening authorization or importing production profiles.

Maintainers can turn these rows into issues after publication. Claim work by commenting
on an issue, wait for scope agreement and submit a focused pull request. No collaborator
needs access to the maintainer's server, WhatsApp account or private data.
