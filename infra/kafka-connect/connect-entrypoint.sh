#!/bin/sh
# Writes the Connect worker config from env vars (set in docker-compose.yml) and starts
# a distributed-mode worker. Distributed mode keeps connector config, source offsets
# (the WAL position) and status in Kafka topics, so a restarted worker resumes.
set -eu

PROPS=/tmp/connect-distributed.properties
cat > "$PROPS" <<EOF
bootstrap.servers=${BOOTSTRAP_SERVERS:-kafka:9092}
group.id=${GROUP_ID:-judge-connect}
config.storage.topic=${CONFIG_STORAGE_TOPIC:-connect_configs}
offset.storage.topic=${OFFSET_STORAGE_TOPIC:-connect_offsets}
status.storage.topic=${STATUS_STORAGE_TOPIC:-connect_statuses}
config.storage.replication.factor=${STORAGE_REPLICATION_FACTOR:-1}
offset.storage.replication.factor=${STORAGE_REPLICATION_FACTOR:-1}
status.storage.replication.factor=${STORAGE_REPLICATION_FACTOR:-1}
offset.flush.interval.ms=${OFFSET_FLUSH_INTERVAL_MS:-10000}
scheduled.rebalance.max.delay.ms=${SCHEDULED_REBALANCE_MAX_DELAY_MS:-300000}
key.converter=org.apache.kafka.connect.storage.StringConverter
value.converter=org.apache.kafka.connect.json.JsonConverter
value.converter.schemas.enable=false
listeners=http://0.0.0.0:8083
rest.advertised.host.name=${ADVERTISED_HOST_NAME:-kafka-connect}
plugin.path=/opt/connect-plugins
config.providers=env
config.providers.env.class=org.apache.kafka.common.config.provider.EnvVarConfigProvider
producer.acks=all
producer.enable.idempotence=true
EOF

# JMX exporter agent: Debezium and Connect metrics on :9404/metrics (Prometheus).
export KAFKA_OPTS="-javaagent:/opt/jmx/jmx_prometheus_javaagent.jar=${JMX_EXPORTER_PORT:-9404}:/opt/jmx/jmx-exporter.yml ${KAFKA_OPTS:-}"

exec /opt/kafka/bin/connect-distributed.sh "$PROPS"
