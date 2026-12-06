// The four services share one image. SERVICE_ROLE picks which one a container runs,
// and each role owns one private directory and one SQLite store under the data root.

export const ROLES = ['vault-release', 'buyer-agent', 'provider-alpha', 'provider-beta'] as const;
export type Role = (typeof ROLES)[number];

export interface RoleLayout {
  /** Directory under the data root, mode 0700, owned by the role's own UID. */
  readonly dir: string;
  /** Store file inside that directory. */
  readonly store: string;
  /** Linux user the container runs as. */
  readonly user: string;
  readonly uid: number;
}

export const LAYOUT: Readonly<Record<Role, RoleLayout>> = {
  'vault-release': { dir: 'vault', store: 'vault.sqlite', user: 'vaultsvc', uid: 1001 },
  'buyer-agent': { dir: 'buyer', store: 'buyer.sqlite', user: 'buyersvc', uid: 1002 },
  'provider-alpha': { dir: 'provalpha', store: 'alpha.sqlite', user: 'provalpha', uid: 1003 },
  'provider-beta': { dir: 'provbeta', store: 'beta.sqlite', user: 'provbeta', uid: 1004 },
};

/** The role SERVICE_ROLE names; any other value is refused with a fixed message that never quotes it. */
export function parseRole(value: string | undefined): Role {
  const role = ROLES.find((r) => r === value);
  if (role === undefined) {
    throw new Error(`SERVICE_ROLE must be one of ${ROLES.join(', ')}`);
  }
  return role;
}

export function storePath(dataRoot: string, role: Role): string {
  const { dir, store } = LAYOUT[role];
  return `${dataRoot.replace(/\/+$/, '')}/${dir}/${store}`;
}
