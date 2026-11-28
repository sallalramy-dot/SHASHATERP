/**
 * Permission catalog. This is the single source of truth for permission codes.
 * The API syncs this list into the `permissions` table at startup, so adding a
 * permission is a code change reviewed in a pull request, while assigning
 * permissions to roles is configuration done by administrators.
 *
 * Naming: <module>.<resource>.<action>
 */
export const PERMISSIONS = {
  // Identity & access
  'iam.users.read': 'View users',
  'iam.users.manage': 'Create, edit and deactivate users',
  'iam.roles.read': 'View roles and permissions',
  'iam.roles.manage': 'Create and edit roles, assign roles to users',

  // Organization
  'org.companies.read': 'View companies, sites and departments',
  'org.companies.manage': 'Edit company configuration, sites and departments',
  'org.sequences.manage': 'Configure document numbering',

  // Approval engine
  'approvals.policies.read': 'View approval policies',
  'approvals.policies.manage': 'Configure approval policies and thresholds',
  'approvals.requests.read': 'View all approval requests in the company',
  'approvals.requests.submit': 'Submit documents for approval',
  'approvals.requests.act': 'Approve, reject or return requests assigned to you',
  'approvals.delegations.manage': 'Delegate your approvals to another user',

  // Audit
  'audit.read': 'View the audit log',

  // Documents
  'documents.read': 'View and download attached documents',
  'documents.upload': 'Upload documents',
  'documents.delete': 'Delete (archive) documents',
} as const;

export type Permission = keyof typeof PERMISSIONS;

export const ALL_PERMISSIONS = Object.keys(PERMISSIONS) as Permission[];
