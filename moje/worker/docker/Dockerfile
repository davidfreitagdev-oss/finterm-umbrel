# Obraz workeru pro Moje v Dockeru (alternativa ke službám systemd, viz CTIMNE.md, kapitola Docker).
# Sestavení ze složky worker:  docker compose -f docker/docker-compose.yml build
# Doporučení: nahraďte značku ubuntu:24.04 otiskem (ubuntu:24.04@sha256:…), aby se obraz neměnil pod rukama.
FROM ubuntu:24.04

RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 util-linux \
      tesseract-ocr tesseract-ocr-ces tesseract-ocr-eng tesseract-ocr-deu tesseract-ocr-osd \
      poppler-utils libjpeg-turbo-progs netpbm libheif-examples libheif-plugin-libde265 ffmpeg \
 && rm -rf /var/lib/apt/lists/*

RUN groupadd --system --gid 10001 moje \
 && useradd --system --uid 10001 --gid 10001 --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin moje \
 && install -d -m 0700 -o 10001 -g 10001 /var/lib/moje-worker /run/moje-nastroje \
 && install -d -m 0755 /opt/moje-worker /opt/moje-worker/modely /etc/moje-worker

COPY moje_worker.py /opt/moje-worker/moje_worker.py

USER 10001:10001
ENTRYPOINT ["python3", "-I", "-X", "utf8", "/opt/moje-worker/moje_worker.py", "-k", "/etc/moje-worker/worker.conf"]
CMD ["bez"]
