# Kafka Connect 4.3.2 (from the broker image already used by the `kafka` service) plus
# the Debezium 3.7.1 Postgres connector plugin, which bundles the Outbox EventRouter SMT.
#
# Why not quay.io/debezium/connect: that image is ~820 MB and bundles every Debezium
# connector; this one adds only the ~10 MB plugin we use to a base image that is already
# pulled. The plugin is pinned by SHA-256 (Maven Central's published SHA-1 also matches).
FROM apache/kafka:4.3.2

ARG DEBEZIUM_VERSION=3.7.1.Final
ARG DEBEZIUM_SHA256=0b2ec2bb5b84dacf4501773aca754bba05c299ca2ae278985f1af260460af955

USER root
RUN mkdir -p /opt/connect-plugins \
 && wget -q -O /tmp/plugin.tar.gz \
    "https://repo1.maven.org/maven2/io/debezium/debezium-connector-postgres/${DEBEZIUM_VERSION}/debezium-connector-postgres-${DEBEZIUM_VERSION}-plugin.tar.gz" \
 && echo "${DEBEZIUM_SHA256}  /tmp/plugin.tar.gz" | sha256sum -c - \
 && tar xzf /tmp/plugin.tar.gz -C /opt/connect-plugins \
 && rm /tmp/plugin.tar.gz

# Prometheus JMX exporter agent (Phase 5): exposes Debezium's streaming metrics, notably
# MilliSecondsBehindSource (commit-to-Debezium lag), on :9404/metrics. Pinned by SHA-256
# (Maven Central's published SHA-1 also matches).
ARG JMX_EXPORTER_VERSION=1.0.1
ARG JMX_EXPORTER_SHA256=7d61f737fd661610ccc14aea79764faa1ea94a340cbc8f0029b3d2edea3d80c1
RUN mkdir -p /opt/jmx \
 && wget -q -O /opt/jmx/jmx_prometheus_javaagent.jar \
    "https://repo1.maven.org/maven2/io/prometheus/jmx/jmx_prometheus_javaagent/${JMX_EXPORTER_VERSION}/jmx_prometheus_javaagent-${JMX_EXPORTER_VERSION}.jar" \
 && echo "${JMX_EXPORTER_SHA256}  /opt/jmx/jmx_prometheus_javaagent.jar" | sha256sum -c -
COPY jmx-exporter.yml /opt/jmx/jmx-exporter.yml

COPY --chmod=755 connect-entrypoint.sh /usr/local/bin/connect-entrypoint.sh
USER appuser

EXPOSE 8083 9404
ENTRYPOINT ["/usr/local/bin/connect-entrypoint.sh"]
