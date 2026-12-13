# Build with the repository root as the Docker build context.
# The resulting image must be pushed and referenced by immutable @sha256 digest.
ARG NODE_BASE_IMAGE=node:22-bookworm-slim
FROM ${NODE_BASE_IMAGE} AS dependency-cache
WORKDIR /opt/sofia-dependency-cache
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --cache /opt/sofia-npm-cache

FROM ${NODE_BASE_IMAGE}
ENV npm_config_cache=/opt/sofia-npm-cache
COPY --from=dependency-cache /opt/sofia-npm-cache /opt/sofia-npm-cache
WORKDIR /workspace
