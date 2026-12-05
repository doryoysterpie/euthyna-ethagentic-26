import { readFileSync, readdirSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';

export class LocalIdentifierError extends Error {
  constructor() {
    super('frozen evidence contains a local identifier');
  }
}

export function checkEvidencePrivacy(directory: string): void {
  const username = userInfo().username;
  const check = (text: string) => {
    const normalized = text.replace(/\\+/g, '/');
    if (/\/(?:home|users)\//i.test(normalized) || text.includes(username)) {
      throw new LocalIdentifierError();
    }
  };
  function visit(dir: string): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      check(entry.name);
      const path = join(dir, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile()) check(readFileSync(path, 'utf8'));
      else throw new Error('unexpected file type in frozen evidence');
    }
  }
  visit(directory);
}
