# shellcheck shell=bash
# Run by test/pages/run.sh in the case's work copy, before the tool.
# The site the Java builder left after selftest-first: its history and
# scan-run.json are in root/, the results it copied are shared/selftest-scan's.
cp ../../shared/selftest-scan/semgrep-results.json ../../shared/selftest-scan/trivy-fs-results.json \
    ../../shared/selftest-scan/trivy-image-results.json root/data/runs/selftest/20261222-081211/
