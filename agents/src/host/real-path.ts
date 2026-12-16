/**
 * agents/src/host/real-path.ts
 *
 * What a path really names, for every part of the host layer (issue #85).
 *
 * One rule, in one place: find the real path first, then decide. A path that
 * goes through a symbolic link can name a file somewhere else, and each part
 * that compared or wrote paths as given got that wrong in its own way.
 */

import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The path of the file an absolute path really names: symlinks followed, and
 * spelled as it is on disk. The part of the path that does not exist yet is
 * kept as written, under the real path of the nearest directory that does.
 *
 * Throws for a symlink that leads nowhere: a write through it would create a
 * file this function cannot name, so the call cannot be checked.
 */
export function realPathOf(absolutePath: string): string {
  const missing: string[] = [];
  let existing = absolutePath;
  for (;;) {
    try {
      return join(realpathSync.native(existing), ...missing);
    } catch {
      if (isSymlink(existing)) {
        throw new Error(`${existing} is a symbolic link that cannot be followed`);
      }
    }
    const parent = dirname(existing);
    if (parent === existing) {
      return absolutePath;
    }
    missing.unshift(basename(existing));
    existing = parent;
  }
}

export function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * The first symbolic link on the way from a directory to a path in it, as a
 * path relative to that directory, or `undefined` when there is none. For a
 * file the layer keeps for itself: through a link, even one that stays in the
 * project, it would be a file some agent may change.
 */
export function linkOnTheWayTo(root: string, relativePath: string): string | undefined {
  const parts = relativePath.split('/');
  return parts.map((_part, index) => parts.slice(0, index + 1).join('/')).find((path) => isSymlink(join(root, path)));
}

/**
 * Whether a module is the program Node was started with. Node gives a module
 * its real path and the program its path as typed, so the two are compared
 * only once both are real. Node also finds `install.js` when started as
 * `install`, and leaves the name as typed.
 */
export function isStartedProgram(moduleUrl: string): boolean {
  const program = process.argv[1];
  if (program === undefined) {
    return false;
  }
  const module = realPathOf(fileURLToPath(moduleUrl));
  return [program, `${program}.js`].some((name) => {
    try {
      return realPathOf(resolve(name)) === module;
    } catch {
      return false;
    }
  });
}
