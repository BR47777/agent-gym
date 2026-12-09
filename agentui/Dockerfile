# Nine-Brain Agent Gym - Python runtime (FastAPI + Google ADK).
#
# Binds 0.0.0.0 inside the container so the port is reachable from the host,
# and serves the landing page, the run console and the A2UI surface bundle.
FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    HOST=0.0.0.0 \
    PORT=8000

WORKDIR /app

# Dependencies first so the layer is cached across source-only changes.
COPY requirements.txt ./
RUN python -m pip install --upgrade pip && pip install -r requirements.txt

# Application source + static assets (landing page, console, A2UI bundle).
COPY . .

EXPOSE 8000

# Liveness probe against the service's own /api/health endpoint.
HEALTHCHECK --interval=30s --timeout=3s --start-period=15s --retries=3 \
    CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8000/api/health').status == 200 else 1)"

CMD ["python", "app.py"]
