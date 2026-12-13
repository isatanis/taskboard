export default function RepoChips({
  repositories,
}: {
  repositories: readonly { id: number; name: string }[];
}) {
  if (repositories.length === 0) return null;
  return (
    <ul className="chip-row" aria-label="Repositories">
      {repositories.map((repository) => (
        <li key={repository.id} className="chip repo-chip">
          {repository.name}
        </li>
      ))}
    </ul>
  );
}
