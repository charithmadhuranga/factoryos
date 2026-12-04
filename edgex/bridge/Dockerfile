FROM python:3.12.8-slim-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /app
COPY simulator/requirements.txt /tmp/requirements.txt
RUN pip install --no-cache-dir --requirement /tmp/requirements.txt \
    && rm /tmp/requirements.txt

COPY edgex/bridge /app/factoryos_bridge
COPY simulator/config/machines.yaml /config/machines.yaml
COPY contracts/v1 /contracts/v1

USER 10002:10002
ENTRYPOINT ["python", "-m", "factoryos_bridge.bridge"]
