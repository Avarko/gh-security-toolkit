mkdir -p out out/tests
ln -s ../../../shared/selftest-scan/trivy-fs-results.json out/trivy-fs-results.json
ln -s ../../../shared/selftest-reports/coverage out/coverage
ln -s ../../../../shared/selftest-reports/tests/index.html out/tests/index.html
printf 'dependabot' > out/DEPENDABOT_SUMMARY.md
chmod 750 out/DEPENDABOT_SUMMARY.md
