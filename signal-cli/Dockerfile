# Etapa 1: descarga y extracción en la arquitectura nativa de la Mac (arm64).
FROM --platform=$BUILDPLATFORM alpine:3 AS fetch
ARG SIGNAL_CLI_VERSION=0.14.9
ADD https://github.com/AsamK/signal-cli/releases/download/v${SIGNAL_CLI_VERSION}/signal-cli-${SIGNAL_CLI_VERSION}.tar.gz /tmp/sc.tar.gz
RUN tar -xzf /tmp/sc.tar.gz -C /opt && mv /opt/signal-cli-${SIGNAL_CLI_VERSION} /opt/signal-cli

# Etapa 2: imagen final amd64 (corre con Rosetta). signal-cli 0.14.x requiere Java 25.
FROM eclipse-temurin:25-jre
COPY --from=fetch /opt/signal-cli /opt/signal-cli
USER ubuntu
ENTRYPOINT ["/opt/signal-cli/bin/signal-cli", "--config", "/data"]
