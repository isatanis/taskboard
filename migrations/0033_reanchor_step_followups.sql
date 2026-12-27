-- Follow-ups filed from a review or QA run used to link to the step
-- issue. After those issues become steps, re-anchor every such link
-- onto the source so the follow-up still names the work it came from.
-- The automatic related_to between a step and its source stays.
DO $$
DECLARE
  rec RECORD;
  new_source integer;
  new_target integer;
  swapped integer;
BEGIN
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
    IF new_source IS NULL OR new_target IS NULL OR new_source = new_target THEN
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
END $$;
