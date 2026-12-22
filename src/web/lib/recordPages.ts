import type { RepositoryResponse } from '../../shared/contracts.js';

export function projectPath(slug: string): string {
  return `/projects/${encodeURIComponent(slug)}`;
}

export function repositoryPath(slug: string): string {
  return `/repositories/${encodeURIComponent(slug)}`;
}

export function replaceById<T extends { id: number }>(rows: readonly T[], saved: T): T[] {
  return rows.map((row) => (row.id === saved.id ? saved : row));
}

export function defaultRepositoriesLabel(
  ids: readonly number[],
  repositories: readonly Pick<RepositoryResponse, 'id' | 'name'>[],
): string {
  if (ids.length === 0) return 'No default repositories';
  const names = ids
    .map((id) => repositories.find((repository) => repository.id === id)?.name ?? `#${String(id)}`)
    .join(', ');
  return `${String(ids.length)} default ${ids.length === 1 ? 'repository' : 'repositories'}: ${names}`;
}

export const SETTINGS_SUBJECTS = [
  { id: 'tokens', label: 'MCP tokens' },
  { id: 'agents', label: 'Managed agents' },
  { id: 'automations', label: 'Automations' },
  { id: 'github', label: 'GitHub' },
  { id: 'notifications', label: 'Notifications' },
  { id: 'password', label: 'Password' },
] as const;

export type SettingsSubject = (typeof SETTINGS_SUBJECTS)[number]['id'];

export function parseSettingsSubject(value: string | null): SettingsSubject {
  return SETTINGS_SUBJECTS.find((subject) => subject.id === value)?.id ?? 'tokens';
}
