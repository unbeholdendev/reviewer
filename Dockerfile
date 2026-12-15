FROM oven/bun:1.4

RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates curl ripgrep \
  && rm -rf /var/lib/apt/lists/*

ARG AGY_URL=https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.27-6126849739325440/linux-x64/cli_linux_x64.tar.gz
ARG AGY_SHA512=10e4b681c388e020d56f25e07c1838d5dee2a23a57b2cd36bc354c02a58d212b6cbc3b0b7e713c8acd697ac1e74317abbd60aeebb6351ae21c3a158c7ecef8be
RUN curl -fsSL -o /tmp/agy.tar.gz "$AGY_URL" \
  && echo "$AGY_SHA512  /tmp/agy.tar.gz" | sha512sum -c - \
  && tar -xzf /tmp/agy.tar.gz -C /usr/local/bin antigravity \
  && mv /usr/local/bin/antigravity /usr/local/bin/agy \
  && rm /tmp/agy.tar.gz

WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --production --frozen-lockfile
COPY src src
COPY prompts prompts

EXPOSE 3000
CMD ["bun", "src/server.ts"]
