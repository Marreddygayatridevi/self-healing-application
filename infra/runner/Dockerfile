FROM node:22-bookworm-slim

# Pin the package-manager major version used by this monorepo. The image is
# built once; individual jobs never receive GitHub, database, or LLM secrets.
RUN corepack enable && corepack prepare pnpm@10.20.0 --activate

USER node
WORKDIR /workspace
