# Security scan

Gitleaks [8.30.1](https://github.com/gitleaks/gitleaks/releases/tag/v8.30.1) (MIT)
and OSV-Scanner [2.8.1](https://github.com/google/osv-scanner/releases/tag/v2.8.1)
(Apache-2.0) are pinned to official Linux release asset SHA-256 digests on x64 and ARM64.
OSV only runs when explicitly enabled: it sends dependency names and versions to api.osv.dev. It disables call analysis, transitive resolution and directory fingerprint scanning; it does not compile the candidate or query native registries. A previously present advisory for the same package and lockfile remains a baseline finding even if its version changes.
A network failure, missing tool, archive or scan incompatibility blocks the check.
Gitleaks must produce only the fixed template report and never persist stderr.
Candidate-local .gitleaksignore is refused instead of allowing the candidate to suppress findings.

The secrets check scans both snapshots and every commit in the exact base-to-head range. It refuses incomplete or shallow history unless the trusted Paws Git relay can hydrate the required objects.
