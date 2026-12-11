import fs from "node:fs";
import path from "node:path";

/**
 * Write `file` via a temp name opened with `wx`, so an existing symlink at that
 * path is refused instead of followed. The temp file is removed if the write
 * or rename fails.
 */
export function writeAtomic(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  let created = false;
  try {
    const fd = fs.openSync(tmp, "wx");
    created = true;
    try {
      fs.writeFileSync(fd, text);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
    created = false;
  } catch (err) {
    if (created) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        /* already gone */
      }
    }
    throw err;
  }
}
