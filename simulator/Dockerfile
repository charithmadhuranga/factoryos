FROM python:3.12.8-slim-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /app

COPY simulator/requirements.txt ./requirements.txt
RUN pip install --no-cache-dir --requirement requirements.txt

COPY simulator/factoryos_simulator ./factoryos_simulator
COPY simulator/config ./config
COPY contracts/v1 /contracts/v1

RUN mkdir -p /state && chown -R 10001:10001 /app /state
USER 10001:10001

CMD ["python", "-m", "factoryos_simulator.main"]
