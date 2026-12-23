import type { ReactNode } from 'react';
import type { WorkOrderSnapshot } from '../../shared/contracts.js';
import Markdown from './Markdown.js';

// A snapshot criterion is one raw line of the acceptance criteria, list marker included.
const LIST_MARKER = /^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s*)?/;

/** The immutable approved snapshot, collapsed: it mostly repeats the issue above. */
export default function ApprovedPlan({
  snapshot,
  currentDescription,
  children,
}: {
  snapshot: WorkOrderSnapshot;
  currentDescription: string;
  children?: ReactNode;
}) {
  return (
    <details className="work-subsection work-disclosure">
      <summary>Approved plan</summary>
      <Markdown>{snapshot.objective}</Markdown>
      {snapshot.description === currentDescription ? (
        <p className="state-message">Description: the same as on this issue.</p>
      ) : (
        <Markdown>{snapshot.description}</Markdown>
      )}
      <ul className="work-criteria-list">
        {snapshot.criteria.map((c) => (
          <li key={c.id}>
            <code>{c.id}</code>
            <Markdown>{c.text.replace(LIST_MARKER, '')}</Markdown>
          </li>
        ))}
      </ul>
      {children}
    </details>
  );
}
