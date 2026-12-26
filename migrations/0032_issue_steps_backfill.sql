-- Mark existing review and QA issues as steps of their source. Existing
-- keys stay so old links still resolve. An issue later reused for
-- ordinary work (implement, research or refine) stays a task.
-- Compare work_order_kind as text: a fresh database applies every
-- migration in one transaction, and Postgres refuses a newly added
-- enum value until that transaction commits.
UPDATE issues AS step
SET kind = 'review_step',
    source_issue_id = rr.source_issue_id
FROM review_requests rr
WHERE step.id = rr.review_issue_id
  AND step.kind = 'task'
  AND NOT EXISTS (
    SELECT 1
    FROM work_orders wo
    WHERE wo.issue_id = step.id
      AND wo.kind::text IN ('implement', 'research', 'refine')
  );--> statement-breakpoint
UPDATE issues AS step
SET kind = 'review_step',
    source_issue_id = picked.source_id
FROM (
  SELECT DISTINCT ON (candidate.id)
    candidate.id AS step_id,
    src.id AS source_id
  FROM issues candidate
  INNER JOIN work_orders wo
    ON wo.issue_id = candidate.id
   AND wo.kind::text = 'review'
  INNER JOIN issue_links l
    ON l.kind = 'related_to'
   AND (l.source_id = candidate.id OR l.target_id = candidate.id)
  INNER JOIN issues src
    ON src.id = CASE
      WHEN l.source_id = candidate.id THEN l.target_id
      ELSE l.source_id
    END
  WHERE candidate.kind = 'task'
    AND src.id <> candidate.id
    AND src.kind = 'task'
    AND NOT EXISTS (
      SELECT 1
      FROM work_orders ordinary
      WHERE ordinary.issue_id = candidate.id
        AND ordinary.kind::text IN ('implement', 'research', 'refine')
    )
    -- A neighbor that is itself only a review issue is not the source.
    AND NOT EXISTS (
      SELECT 1
      FROM work_orders reviewish
      WHERE reviewish.issue_id = src.id
        AND reviewish.kind::text = 'review'
        AND NOT EXISTS (
          SELECT 1
          FROM work_orders ordinary_src
          WHERE ordinary_src.issue_id = src.id
            AND ordinary_src.kind::text IN ('implement', 'research', 'refine')
        )
    )
  ORDER BY candidate.id,
    CASE
      WHEN candidate.title LIKE '% ' || src.key || ' %'
        OR candidate.description_md LIKE '% ' || src.key || ' %'
        OR candidate.description_md LIKE '% ' || src.key || ' (%'
      THEN 0
      ELSE 1
    END,
    CASE
      WHEN EXISTS (
        SELECT 1 FROM review_requests rr WHERE rr.source_issue_id = src.id
      ) THEN 0
      ELSE 1
    END,
    src.id
) picked
WHERE step.id = picked.step_id;--> statement-breakpoint
UPDATE issues AS step
SET kind = 'qa_step',
    source_issue_id = qr.source_issue_id
FROM qa_requests qr
WHERE step.id = qr.qa_issue_id
  AND step.kind = 'task'
  AND NOT EXISTS (
    SELECT 1
    FROM work_orders wo
    WHERE wo.issue_id = step.id
      AND wo.kind::text IN ('implement', 'research', 'refine')
  );
