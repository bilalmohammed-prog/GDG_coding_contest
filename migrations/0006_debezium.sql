-- Debezium outbox connector (ARCHITECTURE.md §3.8).
--
-- Least privilege: the connector logs in as `debezium`, which may replicate and read
-- event_outbox, nothing else. The publication is created here, not by Debezium
-- (publication.autocreate.mode=disabled): creating one FOR TABLE needs ownership of
-- the table, which the connector must not have.
--
-- publish = 'insert': cleanup deletes (reconciler, 7-day retention) and any update
-- never enter the replication stream, so they can't become Kafka messages.
--
-- The password is a local-only credential, like postgres/postgres in compose. Kafka
-- Connect reads it from its environment (DEBEZIUM_DB_PASSWORD), not from the
-- connector JSON.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'debezium') THEN
    CREATE ROLE debezium WITH LOGIN REPLICATION PASSWORD 'debezium';
  END IF;
END $$;

DO $$
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO debezium', current_database());
END $$;
GRANT USAGE ON SCHEMA public TO debezium;
-- The initial snapshot reads the table; streaming needs only REPLICATION.
GRANT SELECT ON event_outbox TO debezium;

CREATE PUBLICATION judge_outbox_pub FOR TABLE event_outbox WITH (publish = 'insert');

-- Outbox cleanup (reconciler, daily) deletes by age.
CREATE INDEX event_outbox_created_at_idx ON event_outbox (created_at);
