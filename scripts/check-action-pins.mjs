// Checks that every action used under .github/ is named by its commit, with
// the version as a comment, the form Dependabot keeps current:
//
//   uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0
//
// Actions of this repo (./.github/actions/...) need no commit.
//
//   node scripts/check-action-pins.mjs
import { readdirSync, readFileSync } from 'node:fs';

const PINNED = /^[\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d+(\.\d+)*$/;

const files = ['.github/workflows', '.github/actions'].flatMap((dir) =>
  readdirSync(dir, { recursive: true })
    .filter((name) => /\.ya?ml$/.test(name))
    .map((name) => `${dir}/${name.replaceAll('\\', '/')}`));

const problems = [];
let count = 0;
for (const file of files) {
  readFileSync(file, 'utf8').split(/\r?\n/).forEach((line, index) => {
    if (/^\s*#/.test(line)) return;
    const uses = /(?:^|[\s{,])["']?uses["']?:\s*(.*?)\s*$/.exec(line)?.[1];
    if (uses === undefined) return;
    count += 1;
    if (uses.startsWith('./') || PINNED.test(uses)) return;
    problems.push(`${file}:${index + 1}: ${uses}`);
  });
}

if (problems.length > 0) {
  console.error('Name these actions by commit, as in "uses: owner/action@<commit> # v1.2.3":');
  for (const problem of problems) console.error(`  ${problem}`);
  process.exit(1);
}
console.log(`${count} uses lines checked in ${files.length} files.`);
