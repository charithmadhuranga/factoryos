FROM nodered/node-red:4.0.9

USER root
WORKDIR /opt/factoryos

COPY nodered/package.json nodered/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund \
    && npm cache clean --force

COPY nodered/lib ./lib
COPY nodered/nodes ./nodes
COPY nodered/settings.js ./settings.js
COPY nodered/docker-entrypoint.js ./docker-entrypoint.js
COPY nodered/flows.json ./flows/flows.json
COPY contracts/v1 ./contracts/v1
COPY simulator/config/machines.yaml ./config/machines.yaml
COPY edgex/device-service/devices/factoryos-devices.yml ./config/factoryos-devices.yml

# Only the flows directory is writable (editor deploys and the generated credentials file).
RUN chown -R node-red:node-red /opt/factoryos/flows \
    && chmod -R a-w /opt/factoryos/lib /opt/factoryos/nodes /opt/factoryos/contracts /opt/factoryos/config

USER node-red
WORKDIR /usr/src/node-red
# The base entrypoint passes $FLOWS as a positional argument, which would override
# settings.flowFile and load an empty /data/flows.json. Leave it empty.
ENV FACTORYOS_APP_ROOT=/opt/factoryos \
    NODE_ENV=production \
    FLOWS=""
ENTRYPOINT ["/bin/bash", "-c", "node /opt/factoryos/docker-entrypoint.js && exec ./entrypoint.sh --settings /opt/factoryos/settings.js"]
