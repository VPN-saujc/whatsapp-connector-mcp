FROM node:22-bookworm-slim AS node
WORKDIR /src
COPY connector/package.json connector/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM python:3.12-slim-bookworm AS python
COPY mcp/requirements.lock /tmp/mcp.lock
COPY connector/requirements.lock /tmp/connector.lock
RUN pip install --no-cache-dir -r /tmp/mcp.lock -r /tmp/connector.lock && pip check

FROM python AS runtime
RUN sed -i 's|http://deb.debian.org|https://deb.debian.org|g' /etc/apt/sources.list.d/debian.sources \
    && apt-get update && apt-get install -y --no-install-recommends \
       chromium chromium-sandbox ffmpeg fonts-liberation socat \
    && rm -rf /var/lib/apt/lists/* \
    && useradd -m -u 10001 -s /usr/sbin/nologin wa \
    && install -d -o wa -g wa -m 0700 /state/personal /state/work /state/mcp
ENV PYTHONDONTWRITEBYTECODE=1 WA_DOCUMENT_PYTHON=/usr/local/bin/python \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium
WORKDIR /app
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /src/node_modules connector/node_modules
COPY connector/ connector/
COPY mcp/ mcp/
COPY scripts/ scripts/
COPY LICENSE.txt NOTICE.md ./
USER wa
CMD ["node", "connector/server.js"]
