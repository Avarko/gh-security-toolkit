# shellcheck shell=bash
# Run by test/pages/run.sh in the case's work copy, before the tool.
mkdir -p out/tests/empty out/coverage
printf x > out/tests/empty/../a.txt
ln -s ../../../../shared/selftest-reports/index.html out/tests/linked.html
