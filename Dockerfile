FROM debian:bookworm-slim AS softphone
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates cmake curl g++ gcc libopus-dev libssl-dev make patch pkg-config zlib1g-dev
COPY scripts/build-baresip.sh /build/scripts/
COPY third_party /build/third_party
RUN /build/scripts/build-baresip.sh /opt/baresip

FROM debian:bookworm-slim AS models
RUN apt-get update && apt-get install -y --no-install-recommends bzip2 ca-certificates curl
COPY scripts/get-models.sh /build/scripts/
RUN /build/scripts/get-models.sh /models

FROM node:22-bookworm-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates espeak-ng libopus0 libssl3 \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=softphone /opt/baresip /opt/baresip
COPY --from=models /models ./models
COPY src ./src
COPY public ./public
COPY LICENSE THIRD_PARTY_NOTICES.md ./
RUN mkdir data && chown node:node data
ENV NODE_ENV=production HOST=0.0.0.0 BARESIP=/opt/baresip/bin/baresip
USER node
VOLUME /app/data
EXPOSE 8787
HEALTHCHECK CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 8787) + '/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["npm", "start", "--silent"]
