import { parseStrictJson } from '../src/chain/strict-json.ts';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { homedir, hostname as machineHostname, userInfo } from 'node:os';
import { join } from 'node:path';
import { checkReplayArchive } from './replay-archive.ts';

const rules = parseStrictJson(
  readFileSync(new URL('../../../scripts/privacy-rules.json', import.meta.url), 'utf8'),
) as Record<'home' | 'email' | 'hostname' | 'refusal', string>;
const home = new RegExp(rules.home);
const hostname = new RegExp(rules.hostname);
const email = new RegExp(rules.email, 'g');
const refusal = new RegExp('^(?:' + rules.refusal + ')$');

function normalized(text: string): string {
  for (;;) {
    const decoded = text.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
      .replace(/\\u00([0-7][0-9a-f])/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
      .replace(/\\([/\\])/g, '$1');
    if (decoded === text) return text.replaceAll('\\', '/');
    text = decoded;
  }
}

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

export function checkArtifactPrivacy(directory: string): void {
  inspectPrivacy(directory, false);
}

export function checkEvidencePrivacy(directory: string): void {
  inspectPrivacy(directory, true);
}

function inspectPrivacy(directory: string, frozen: boolean): void {
  const username = userInfo().username;
  const host = machineHostname().toLowerCase();
  const check = (text: string) => {
    const plain = normalized(text);
    const lower = plain.toLowerCase();
    const tokens = lower.split(/[^a-z0-9_.-]+/);
    const localRoot = /file:\/\/|~\/|\/(?:tmp|var\/folders|private|Users|home|opt|root)(?:\/|\b)|[a-zA-Z]:\/(?!\/)/;
    const otherAbsolutePath = /(?:^|[\s"'=(,:])\/(?!\/)[^\s"'/?#]+\/[^\s"'?#]+/m;
    const outsideContainer = plain.replace(/\/app\/docker\/addresses\.json(?=$|[\s"'\]},;)])/g, '<ADDRESSES>');
    const localHost = tokens.some(token => /(?:^|\.)[a-z0-9-]+\.(?:lan|internal|corp|home|localdomain)\b/.test(token));
    if ((frozen && (localRoot.test(plain) || otherAbsolutePath.test(outsideContainer))) ||
        tokens.includes(host) || localHost || home.test(plain) || lower.includes(username.toLowerCase()) || hostname.test(plain) ||
        (plain.includes('@') && Array.from(plain.matchAll(email)).some(([address]) => !refusal.test(address.replace(/^['`]+/, ''))))) {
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
        const entry = join(path, name);
        if (frozen && path === directory && name === 'breaks') {
          checkReplayArchive(entry);
          checkArtifactPrivacy(entry);
        } else {
          visit(entry);
        }
      }
    } else {
      throw new Error('unexpected file type in frozen evidence');
    }
  }
  visit(directory);
}
