import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';

export class LocalIdentifierError extends Error {
  constructor() { super('frozen evidence contains a local identifier'); }
}

export function scrubOutput(text: string, repository: string): string {
  const locations = new Map<string, string>();
  for (const [path, token] of [[homedir(), '<HOME>'], [repository, '<REPOSITORY>'], ['/checkout', '<REPOSITORY>']] as const) {
    for (const location of [path, ...(path === '/checkout' ? [] : [realpathSync(path)])]) {
      for (const spelling of [location, location.replaceAll('\\', '/'), location.replaceAll('\\', '\\\\')]) {
        locations.set(spelling, token);
      }
    }
  }
  for (const [location, token] of [...locations].sort(([a], [b]) => b.length - a.length)) {
    text = text.replaceAll(location, token);
  }
  return text;
}

export function checkEvidencePrivacy(directory: string): void {
  const username = userInfo().username;
  const check = (text: string) => {
    if (/\/(?:users|home)\/[^\s/]+/i.test(text.replace(/\\+/g, '/')) ||
        text.includes(username) || /[\w.!#$%&'*+/=?^_`{|}~-]+@(?:[\w-]+\.)+[a-z]{2,}/i.test(text)) {
      throw new LocalIdentifierError();
    }
  };
  function visit(path: string) {
    const stat = lstatSync(path);
    if (stat.isFile()) {
      check(readFileSync(path, 'utf8'));
    } else if (stat.isDirectory()) {
      for (const name of readdirSync(path)) {
        check(name);
        visit(join(path, name));
      }
    } else {
      throw new Error('unexpected file type in frozen evidence');
    }
  }
  visit(directory);
}
