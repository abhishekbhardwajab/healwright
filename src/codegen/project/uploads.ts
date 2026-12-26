import { readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

const MAX_FILE = 20 * 1024 * 1024;
const MAX_ALL = 50 * 1024 * 1024;

/**
 * Reads the files that tests attach, for the project's test-files folder.
 * Only files inside `root` are read (links are followed first), so a test
 * cannot name any other file of this computer. Files that are missing or too
 * large are left out, and the project says so.
 */
export function uploadReader(root: string): (source: string) => Buffer | undefined {
  let left = MAX_ALL;
  return (source) => {
    try {
      const file = realpathSync(path.resolve(source));
      const size = statSync(file).size;
      if (!file.startsWith(realpathSync(root) + path.sep) || !statSync(file).isFile() || size > Math.min(MAX_FILE, left)) return undefined;
      left -= size;
      return readFileSync(file);
    } catch { return undefined; }
  };
}
