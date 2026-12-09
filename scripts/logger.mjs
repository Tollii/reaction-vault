/**
 * Single shared structured JSON logger for build and CI scripts.
 * Follows logging-best-practices: JSON format, info/error levels only,
 * automatic environment context, one wide event per script run.
 */

const baseEnvironment = {
  service: "reaction-vault-build",
  version: process.env.npm_package_version ?? "0.1.0",
  commit_hash: process.env.VERCEL_GIT_COMMIT_SHA ?? process.env.GITHUB_SHA,
  branch: process.env.VERCEL_GIT_COMMIT_REF ?? process.env.GITHUB_REF_NAME,
  environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? "local",
  node_version: process.version,
};

function emit(level, event) {
  const line = JSON.stringify({
    timestamp: new Date().toISOString(),
    level,
    ...baseEnvironment,
    ...event,
  });

  const stream = level === "error" ? process.stderr : process.stdout;
  stream.write(`${line}\n`);
}

export const scriptLogger = {
  info(event) {
    emit("info", event);
  },
  error(event) {
    emit("error", event);
  },
};
