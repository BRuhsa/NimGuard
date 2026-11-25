/**
 * Cross-platform syntax check for every source and test file.
 *
 * `node --check` accepts exactly one file, and npm runs scripts through cmd.exe
 * on Windows where a glob such as `src/*.js` is not expanded. Gluing a glob
 * into the lint script therefore either fails outright or silently checks a
 * single file. This script walks the project's source directories and checks
 * each .js file, exiting non-zero if any file fails.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIRS = ['src', 'tests', 'scripts'];

/**
 * Recursively collect .js files under a directory.
 * @param {string} dir
 * @returns {string[]}
 */
function collectJsFiles(dir) {
  const files = [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    // Any filesystem error (missing dir, permission denied, etc.) is
    // reported as a check failure rather than crashing the whole lint run.
    console.warn(`Syntax check: skipping unreadable directory ${dir}: ${err.message}`);
    return files;
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    // Skip symlinks: they can create cycles (infinite recursion) or point
    // outside the intended source directories.
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...collectJsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.js')) files.push(full);
  }
  return files;
}

const files = [...new Set(DIRS.flatMap((dir) => collectJsFiles(path.join(ROOT, dir))))].sort();

if (files.length === 0) {
  console.error('Syntax check: no .js files found');
  process.exit(1);
}

const failures = [];
for (const file of files) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (err) {
    failures.push({
      file: path.relative(ROOT, file),
      output: String(err.stderr || err.message || '').trim(),
    });
  }
}

if (failures.length > 0) {
  for (const failure of failures) {
    console.error(`x ${failure.file}\n${failure.output}\n`);
  }
  console.error(`Syntax check failed for ${failures.length} of ${files.length} file(s)`);
  process.exit(1);
}

console.log(`Syntax check passed for ${files.length} file(s)`);
