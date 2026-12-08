-- Both new and old Web writers can use this schema during promotion.
CREATE INDEX CONCURRENTLY companion_push_route_address_lookup_idx
  ON companion_push_route (environment, topic, token);
