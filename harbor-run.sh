#!/bin/bash
# Usage: run.sh <repo> <outdir>. Produces every report output the harbor code writes over the fixtures
# and the published compare report, so base and head can be diffed byte for byte.
set -e
R=$1; O=$2; rm -rf $O; mkdir -p $O
cd $R
F=packages/runtime/fixtures
for d in provider-cutoff/nap-compare-review-uncapped-48222762578; do
  n=$(basename $d); bun run packages/runtime/scripts/harbor-report.ts $F/$d $O/report-$n 2>$O/report-$n.stderr
done
# A combined job: the cut-off run with itself as rerun (combine replaces nothing it can't), then its report.
bun run packages/runtime/scripts/harbor-combine.ts $F/provider-cutoff/nap-compare-review-uncapped-48222762578 $F/provider-cutoff/nap-compare-review-uncapped-48222762578 $O/combined >$O/combined.stdout 2>$O/combined.stderr || echo "combine exit $?" >>$O/combined.stderr
bun run packages/runtime/scripts/harbor-compare.ts $F/provider-cutoff/nap-compare-review-uncapped-48222762578 $O/combined $O/compare-leaks 2>$O/compare-leaks.stderr
bun $(dirname $0)/render-published.ts $R > $O/published.md

# The answer-leak fixtures are trial directories; a job of the two exercises the leak rendering.
J=$O/leak-job; mkdir -p $J; cp -R $F/answer-leaks/codex-mteb-copied $F/answer-leaks/nap-mteb-clean $J/
bun run packages/runtime/scripts/harbor-report.ts $J $O/report-leaks 2>$O/report-leaks.stderr
bun run packages/runtime/scripts/harbor-compare.ts $J $J $O/compare-leak-job 2>$O/compare-leak-job.stderr || echo "compare exit $?" >>$O/compare-leak-job.stderr
