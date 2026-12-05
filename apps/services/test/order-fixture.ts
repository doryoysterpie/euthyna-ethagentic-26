import { readFileSync } from 'node:fs';

const shared = import.meta.resolve('@euthyna/shared');
export const fixture = JSON.parse(readFileSync(new URL('../fixtures/order-fixture.json', shared), 'utf8'));
