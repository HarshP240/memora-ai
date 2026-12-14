# syntax=docker/dockerfile:1
# Stage 1: compile the C engine (needs a compiler; the runtime image does not).
FROM debian:bookworm-slim AS engine
RUN apt-get update && apt-get install -y --no-install-recommends build-essential cmake && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY engine ./engine
RUN cmake -S engine -B build -DCMAKE_BUILD_TYPE=Release && cmake --build build --target memora -j"$(nproc)"

# Stage 2: runtime.
FROM python:3.13-slim
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
RUN useradd --create-home --uid 10001 memora
WORKDIR /app/backend
COPY backend/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY backend/app ./app
COPY backend/migrations ./migrations
COPY backend/alembic.ini* ./
COPY --from=engine /src/build/libmemora.so /opt/memora/libmemora.so
ENV MEMORA_ENGINE_LIB=/opt/memora/libmemora.so
USER memora
EXPOSE 8000
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
  CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8000/api/v1/health', timeout=2).status==200 else 1)"
CMD ["uvicorn", "app.main:app_factory", "--factory", "--host", "0.0.0.0", "--port", "8000"]
