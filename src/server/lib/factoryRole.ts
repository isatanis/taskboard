import type { FactoryRole, WorkOrderKind } from '../../shared/contracts.js';

/**
 * Factory roles partition order kinds. A null role keeps the pre-factory
 * eligibility rules so existing registrations stay usable. `qa` orders go
 * only to the `qa` role (or an unset role); implementers and reviewers
 * never take them.
 */
export function factoryRoleAllowsKind(
  role: FactoryRole | null | undefined,
  kind: WorkOrderKind,
): boolean {
  if (role == null) return true;
  if (role === 'reviewer') return kind === 'review';
  if (role === 'qa') return kind === 'qa';
  return kind !== 'review' && kind !== 'qa';
}
