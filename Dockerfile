# syntax=docker/dockerfile:1
FROM alpine:3.22 AS compiler
RUN apk add --no-cache libarchive-tools
# Unofficial COPR package of Anthropic Rattle, commit 3237c14.
ADD --checksum=sha256:8fdc2cfc944f06121f2a10f41d90ac4ebe4020f1b048822d4c84544c64c80859 https://download.copr.fedorainfracloud.org/results/boeroboy/brynzai/fedora-44-x86_64/11573660-rattle/rattle-20261217git3237c14-3.fc44.x86_64.rpm /tmp/rattle.rpm
RUN bsdtar -xf /tmp/rattle.rpm -C / ./usr/bin/rattle ./usr/lib64/rattle

FROM compiler AS build
WORKDIR /project
COPY build.sh .
COPY src/ src/
RUN --network=none CHAT_OUT=unit sh build.sh unit && ./unit && sh build.sh

FROM scratch
COPY --from=build /project/chat /chat
USER 65532:65532
EXPOSE 8080
ENTRYPOINT ["/chat"]
