-- Groups people deleted together (a whole branch) so one restore brings them all back.
ALTER TABLE persons ADD COLUMN deleted_batch uuid;
CREATE INDEX ON persons(deleted_batch) WHERE deleted_batch IS NOT NULL;

-- Branch walk must stop at deleted people, so a removed branch disappears from the tree.
CREATE OR REPLACE FUNCTION branch_person_ids(p_root uuid, p_generations int)
RETURNS TABLE(person_id uuid, generation int)
LANGUAGE sql STABLE AS $$
  WITH RECURSIVE d(id, gen) AS (
    SELECT p_root, 0
    UNION
    SELECT pc.child_id, d.gen + 1
      FROM parent_child pc JOIN d ON pc.parent_id = d.id
      JOIN persons ch ON ch.id = pc.child_id AND ch.deleted_at IS NULL
     WHERE d.gen < p_generations
  ),
  best AS (SELECT id, min(gen) AS gen FROM d GROUP BY id),
  spouses AS (
    SELECT CASE WHEN u.partner_a = b.id THEN u.partner_b ELSE u.partner_a END AS id, b.gen
      FROM best b JOIN unions u ON b.id IN (u.partner_a, u.partner_b)
  )
  SELECT x.id, min(x.gen) FROM (SELECT * FROM best UNION ALL SELECT * FROM spouses) x
    JOIN persons p ON p.id = x.id AND (p.deleted_at IS NULL OR x.id = p_root)
   GROUP BY x.id
$$;
