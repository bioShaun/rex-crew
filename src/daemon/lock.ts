import { dlopen, FFIType } from 'bun:ffi';
import * as fs from 'node:fs';
import * as path from 'node:path';

const libc = dlopen('libc.so.6', {
  flock: {
    args: [FFIType.i32, FFIType.i32],
    returns: FFIType.i32,
  },
});

const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;

export interface DaemonLock {
  release(): void;
}

export function acquireDaemonLock(lockFilePath: string): DaemonLock {
  fs.mkdirSync(path.dirname(lockFilePath), { recursive: true });
  const fd = fs.openSync(lockFilePath, 'a+');

  const ret = libc.symbols.flock(fd, LOCK_EX | LOCK_NB);
  if (ret !== 0) {
    fs.closeSync(fd);
    throw new Error(`Daemon lock already held for: ${lockFilePath}`);
  }

  let released = false;
  const release = () => {
    if (!released) {
      released = true;
      try {
        libc.symbols.flock(fd, LOCK_UN);
      } catch {}
      try {
        fs.closeSync(fd);
      } catch {}
    }
  };

  return { release };
}
