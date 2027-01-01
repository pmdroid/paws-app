#!/bin/sh
# Every file of a run says that the agent reached a tool of Paws.
set -eu
for file in runs/*.txt; do
  [ -e "$file" ] || continue
  grep -qx "update_plan answered" "$file"
done
