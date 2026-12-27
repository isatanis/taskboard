-- 0032 copied review_requests.source_issue_id even when that source was a
-- QA issue, and the detached related_to path could nest a review under a
-- QA issue the same way. After 0032 those QA issues are themselves steps,
-- so the review is missing from the root task. Walk each nested source to
-- the root task. Compare kind as text: a fresh database applies every
-- migration in one transaction.
-- Remember the old source of each re-parented step so the link rewrite
-- below only moves that step off the QA issue, and leaves a related_to
-- between two correctly attached steps of the same root untouched.
DO $$
DECLARE
  rec RECORD;
  reparent RECORD;
  new_source integer;
  new_target integer;
  swapped integer;
  low_id integer;
  high_id integer;
BEGIN
  DROP TABLE IF EXISTS nested_step_reparents;
  CREATE TEMP TABLE nested_step_reparents (
    step_id integer PRIMARY KEY,
    old_source_id integer NOT NULL,
    root_id integer NOT NULL
  );

  INSERT INTO nested_step_reparents (step_id, old_source_id, root_id)
  WITH RECURSIVE ancestry AS (
    SELECT
      step.id AS step_id,
      src.id AS ancestor_id,
      src.kind AS ancestor_kind,
      src.source_issue_id AS next_id,
      ARRAY[step.id] AS path
    FROM issues step
    INNER JOIN issues src ON src.id = step.source_issue_id
    WHERE step.kind::text <> 'task'
      AND src.kind::text <> 'task'
    UNION ALL
    SELECT
      ancestry.step_id,
      parent.id,
      parent.kind,
      parent.source_issue_id,
      ancestry.path || parent.id
    FROM ancestry
    INNER JOIN issues parent ON parent.id = ancestry.next_id
    WHERE ancestry.ancestor_kind::text <> 'task'
      AND NOT parent.id = ANY (ancestry.path)
  )
  SELECT
    step.id,
    step.source_issue_id,
    ancestry.ancestor_id
  FROM ancestry
  INNER JOIN issues step ON step.id = ancestry.step_id
  WHERE ancestry.ancestor_kind::text = 'task'
    AND step.source_issue_id IS DISTINCT FROM ancestry.ancestor_id;

  UPDATE issues AS step
  SET source_issue_id = nested_step_reparents.root_id
  FROM nested_step_reparents
  WHERE step.id = nested_step_reparents.step_id;

  -- 0033 re-anchored follow-ups of a nested review onto the QA step, and
  -- left the review related_to that QA step. Point those links at the root
  -- task. Skip the automatic related_to between a step and its source.
  -- Do not change review_requests source bindings.
  FOR rec IN
    SELECT
      l.id,
      l.kind,
      l.source_id,
      l.target_id,
      src.kind AS source_kind,
      src.source_issue_id AS source_of_source,
      tgt.kind AS target_kind,
      tgt.source_issue_id AS source_of_target
    FROM issue_links l
    INNER JOIN issues src ON src.id = l.source_id
    INNER JOIN issues tgt ON tgt.id = l.target_id
    WHERE src.kind::text <> 'task' OR tgt.kind::text <> 'task'
  LOOP
    IF rec.kind::text = 'related_to' AND (
      (rec.source_kind::text <> 'task' AND rec.source_of_source = rec.target_id)
      OR (rec.target_kind::text <> 'task' AND rec.source_of_target = rec.source_id)
    ) THEN
      CONTINUE;
    END IF;

    new_source := CASE
      WHEN rec.source_kind::text <> 'task' THEN rec.source_of_source
      ELSE rec.source_id
    END;
    new_target := CASE
      WHEN rec.target_kind::text <> 'task' THEN rec.source_of_target
      ELSE rec.target_id
    END;
    IF new_source IS NULL OR new_target IS NULL THEN
      CONTINUE;
    END IF;

    IF new_source = new_target THEN
      IF rec.kind::text = 'related_to' AND EXISTS (
        SELECT 1
        FROM nested_step_reparents n
        WHERE (n.step_id = rec.source_id AND n.old_source_id = rec.target_id)
           OR (n.step_id = rec.target_id AND n.old_source_id = rec.source_id)
      ) THEN
        FOR reparent IN
          SELECT n.step_id, n.root_id
          FROM nested_step_reparents n
          WHERE (n.step_id = rec.source_id AND n.old_source_id = rec.target_id)
             OR (n.step_id = rec.target_id AND n.old_source_id = rec.source_id)
        LOOP
          low_id := LEAST(reparent.step_id, reparent.root_id);
          high_id := GREATEST(reparent.step_id, reparent.root_id);
          IF NOT EXISTS (
            SELECT 1
            FROM issue_links existing
            WHERE existing.source_id = low_id
              AND existing.target_id = high_id
              AND existing.kind = 'related_to'
          ) THEN
            INSERT INTO issue_links (source_id, target_id, kind)
            VALUES (low_id, high_id, 'related_to');
          END IF;
        END LOOP;
        DELETE FROM issue_links WHERE id = rec.id;
      END IF;
      CONTINUE;
    END IF;

    IF rec.kind::text = 'related_to' AND new_source > new_target THEN
      swapped := new_source;
      new_source := new_target;
      new_target := swapped;
    END IF;

    IF EXISTS (
      SELECT 1
      FROM issue_links existing
      WHERE existing.source_id = new_source
        AND existing.target_id = new_target
        AND existing.kind = rec.kind
        AND existing.id <> rec.id
    ) THEN
      DELETE FROM issue_links WHERE id = rec.id;
    ELSE
      UPDATE issue_links
      SET source_id = new_source, target_id = new_target
      WHERE id = rec.id;
    END IF;
  END LOOP;

  DROP TABLE IF EXISTS nested_step_reparents;
END $$;
