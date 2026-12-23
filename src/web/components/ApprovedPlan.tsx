import type { ReactNode } from 'react';
import type { WorkOrderSnapshot } from '../../shared/contracts.js';
import { criterionMarkdown } from '../lib/workLabels.js';
import Markdown from './Markdown.js';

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
      <summary>
        <h3>Approved plan</h3>
        {snapshot.description !== currentDescription && (
          <span className="work-plan-differs">Description differs from the current one</span>
        )}
      </summary>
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
            <Markdown>{criterionMarkdown(c.text)}</Markdown>
          </li>
        ))}
      </ul>
      {children}
    </details>
  );
}
