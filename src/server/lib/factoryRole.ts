import type { FactoryRole, WorkOrderKind } from '../../shared/contracts.js';

/**
 * Factory roles partition order kinds. A null role keeps the pre-factory
 * eligibility rules so existing registrations stay usable. The `qa` kind
 * is not created in this slice, so a QA role acquires nothing.
 */
export function factoryRoleAllowsKind(
  role: FactoryRole | null | undefined,
  kind: WorkOrderKind,
): boolean {
  if (role == null) return true;
  if (role === 'reviewer') return kind === 'review';
  if (role === 'qa') return false;
  return kind !== 'review';
}
