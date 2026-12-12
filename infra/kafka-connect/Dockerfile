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

COPY --chmod=755 connect-entrypoint.sh /usr/local/bin/connect-entrypoint.sh
USER appuser

EXPOSE 8083
ENTRYPOINT ["/usr/local/bin/connect-entrypoint.sh"]
