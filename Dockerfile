FROM debian:bookworm-slim AS wfc_guard
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev && rm -rf /var/lib/apt/lists/*
COPY cloud/wfc_guard.c /tmp/wfc_guard.c
RUN gcc -shared -fPIC -O2 -Wall -Wextra -Werror /tmp/wfc_guard.c -o /tmp/wfc_guard.so -ldl

FROM python:3.12-slim-bookworm
ENV PYTHONUNBUFFERED=1 PORT=8080 CORE_PATH=/app/core/melondsds_libretro.so
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates libstdc++6 libgcc-s1 libgl1 libegl1 libcurl4 libpcap0.8 libasound2 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=wfc_guard /tmp/wfc_guard.so /app/wfc_guard.so
COPY cloud/requirements.txt cloud/native_host.py cloud/server.py ./
RUN pip install --no-cache-dir -r requirements.txt && python -c "from native_host import download_core; download_core()" && python -c "import ctypes; ctypes.CDLL('/app/core/melondsds_libretro.so')"
RUN useradd --create-home --uid 10001 ds && chown -R ds:ds /app
USER ds
EXPOSE 8080
CMD ["sh","-c","exec uvicorn server:app --host 0.0.0.0 --port ${PORT:-8080} --workers 1 --ws websockets --ws-max-size 4096 --ws-max-queue 4 --no-access-log"]
