# The hub (docs/hub.md): the page, the sign-in and the machines that joined. Nodes are not images, they update themselves (docs/updates.md).

FROM node:22-bookworm-slim AS build
WORKDIR /src
COPY package.json package-lock.json ./
# Neither bundle needs a native module, so no package's install script has to run.
RUN npm ci --ignore-scripts --include=dev --no-audit --no-fund
COPY vite.config.ts tsconfig.json ./
COPY scripts scripts
COPY shared shared
COPY server server
COPY client client
# After what takes long and stays the same: these differ for every commit. Browsers and nodes compare the build, so it has to be the commit.
ARG SOURCE_COMMIT
ARG COMMIT=$SOURCE_COMMIT
RUN echo "$COMMIT" | grep -Eqx '[0-9a-f]{40}([0-9a-f]{24})?' || { echo "error: the commit is not known: --build-arg COMMIT=\$(git rev-parse HEAD)."; exit 1; }
RUN node scripts/build.mjs --sha "$COMMIT"
# What the image holds, and proof that it runs with no more than that.
RUN mkdir -p /app/dist/server /app/node_modules /app/scripts \
 && cp -r dist/client dist/build.json /app/dist/ && cp dist/server/main.js /app/dist/server/ \
 && cp -r node_modules/ws /app/node_modules/ && cp package.json /app/ && cp scripts/healthcheck.mjs /app/scripts/ \
 && find /app/dist/client -name '*.map' -delete \
 && node scripts/smoke.mjs --hub --release /app --sha "$COMMIT"

FROM node:22-bookworm-slim
WORKDIR /app
COPY --from=build /app ./
RUN mkdir -p /data && chown node:node /data
ENV NODE_ENV=production \
    HOME=/home/node \
    DECK_MODE=hub \
    DECK_BIND=0.0.0.0 \
    DECK_PORT=8080 \
    DECK_DATA=/data \
    DECK_CONFIG=/data/config
EXPOSE 8080
# In a rolling update both hubs are asked until the start period is over, and the new one has no servers yet: so it is short.
HEALTHCHECK --interval=10s --timeout=5s --start-period=3s --start-interval=1s --retries=5 CMD ["node", "scripts/healthcheck.mjs"]
# A volume may belong to root. This much is done as root, and the server runs without its rights.
ENTRYPOINT ["/bin/sh", "-c", "[ \"$(id -u)\" = 0 ] || exec \"$@\"; chown -R node:node /data && exec setpriv --reuid=node --regid=node --init-groups --no-new-privs --inh-caps=-all \"$@\"", "hub"]
CMD ["node", "dist/server/main.js"]
