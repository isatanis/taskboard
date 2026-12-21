import { describe, expect, it } from 'vitest';
import { factoryRoleAllowsKind } from '../../src/server/lib/factoryRole.js';

describe('factoryRoleAllowsKind', () => {
  it('keeps pre-factory eligibility when the role is unset', () => {
    expect(factoryRoleAllowsKind(null, 'implement')).toBe(true);
    expect(factoryRoleAllowsKind(null, 'review')).toBe(true);
    expect(factoryRoleAllowsKind(null, 'refine')).toBe(true);
    expect(factoryRoleAllowsKind(null, 'qa')).toBe(true);
  });

  it('lets a reviewer take only review work', () => {
    expect(factoryRoleAllowsKind('reviewer', 'review')).toBe(true);
    expect(factoryRoleAllowsKind('reviewer', 'implement')).toBe(false);
    expect(factoryRoleAllowsKind('reviewer', 'research')).toBe(false);
    expect(factoryRoleAllowsKind('reviewer', 'refine')).toBe(false);
    expect(factoryRoleAllowsKind('reviewer', 'qa')).toBe(false);
  });

  it('lets an implementer take every kind except review and qa', () => {
    expect(factoryRoleAllowsKind('implementer', 'implement')).toBe(true);
    expect(factoryRoleAllowsKind('implementer', 'research')).toBe(true);
    expect(factoryRoleAllowsKind('implementer', 'refine')).toBe(true);
    expect(factoryRoleAllowsKind('implementer', 'review')).toBe(false);
    expect(factoryRoleAllowsKind('implementer', 'qa')).toBe(false);
  });

  it('lets a QA role take only qa work', () => {
    expect(factoryRoleAllowsKind('qa', 'qa')).toBe(true);
    expect(factoryRoleAllowsKind('qa', 'implement')).toBe(false);
    expect(factoryRoleAllowsKind('qa', 'review')).toBe(false);
  });
});
