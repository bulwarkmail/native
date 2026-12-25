// Checks that no `run:` script under .github/ holds a ${{ }} expression.
// GitHub pastes the value into the script text before the shell reads it, so
// a value goes through the step's `env:` and is used as "$NAME":
//
//   env:
//     TAG: ${{ github.event.release.tag_name }}
//   run: echo "$TAG"
//
//   node scripts/check-run-expressions.mjs
import { readdirSync, readFileSync } from 'node:fs';

const files = ['.github/workflows', '.github/actions'].flatMap((dir) =>
  readdirSync(dir, { recursive: true })
    .filter((name) => /\.ya?ml$/.test(name))
    .map((name) => `${dir}/${name.replaceAll('\\', '/')}`));

const problems = [];
let count = 0;
for (const file of files) {
  // Column of the `run` key whose script the current line may belong to.
  let runColumn = -1;
  readFileSync(file, 'utf8').split(/\r?\n/).forEach((line, index) => {
    if (runColumn >= 0 && line.trim() !== '' && line.search(/\S/) <= runColumn) runColumn = -1;
    if (runColumn < 0) {
      const start = /^(\s*(?:-\s+)?)["']?run["']?:(?:\s|$)/.exec(line);
      if (!start) return;
      runColumn = start[1].length;
      count += 1;
    }
    if (line.includes('${{')) problems.push(`${file}:${index + 1}: ${line.trim()}`);
  });
}

if (problems.length > 0) {
  console.error('Pass these values through the step\'s env and use "$NAME" in the script:');
  for (const problem of problems) console.error(`  ${problem}`);
  process.exit(1);
}
console.log(`${count} run scripts checked in ${files.length} files.`);
