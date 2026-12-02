-- A legacy address shared by members has no proven owner. Clear each such
-- enrollment so the next authenticated registration can establish ownership.
LOCK TABLE companion_push_route IN SHARE ROW EXCLUSIVE MODE;
DELETE FROM companion_push_route AS route
USING (
  SELECT environment, topic, token
  FROM companion_push_route
  GROUP BY environment, topic, token
  HAVING count(*) > 1
) AS ambiguous
WHERE (route.environment, route.topic, route.token) =
      (ambiguous.environment, ambiguous.topic, ambiguous.token);

CREATE UNIQUE INDEX IF NOT EXISTS companion_push_route_address_key
  ON companion_push_route (environment, topic, token);

DROP INDEX IF EXISTS companion_push_route_address_lookup_idx;
