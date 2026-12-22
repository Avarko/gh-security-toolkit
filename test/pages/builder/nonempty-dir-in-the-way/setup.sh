# shellcheck shell=bash
# Run by test/pages/run.sh in the case's work copy, before the tool.
# A dashboard of one file, so that how far the copy gets before it fails
# does not depend on the order the file system lists a directory in.
mkdir -p dash/assets root/assets/index-3f9a1c.js/x
echo 'console.log("dashboard");' > dash/assets/index-3f9a1c.js
