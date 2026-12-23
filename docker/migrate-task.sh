#!/bin/sh
# The CDK migration task's program (cdk/lib/migration-stack.ts): migrate → login roles →
# bootstrap → register the scan worker's token. Each step runs only if the one before it
# succeeded, and any failure exits non-zero, which stops the deploy before the service stacks
# roll.
#
# 1. Migrate (`packages/db`).
# 2. Create or reset the two login roles (`login-roles-cli.ts`) — only when API_DATABASE_URL and
#    WORKER_DATABASE_URL are both set. It runs after the migrations because the parent roles
#    mpc_app and mpc_worker, and the schemas the run grants USAGE on, are the migrations' work;
#    and before the service stacks deploy, so the roles exist by the time a task connects as one.
#    Safe to re-run: missing roles are created, existing ones have their password reset to the
#    one the DSN already carries, which is the value the services are about to use.
# 3. Bootstrap the first operator (`bootstrap-cli.ts`) — only when BOOTSTRAP_EMAIL is set. Unset is
#    the normal state of an environment that already has its operators: the step is skipped with
#    a log line. Every run with the same inputs is a no-op (docs/operations/deployment.md).
# 4. Register the scan worker's token (`service-token ensure`) for the `scan-worker` service
#    subject, created on first use, so one deploy is enough on a brand-new environment.
#
# Secrets: SCAN_SERVICE_TOKEN, BOOTSTRAP_EMAIL (personal data) and the two service DSNs (each
# carries a password) are moved into unexported shell variables before anything runs, so the
# migration never sees them; each is handed, in its environment and never on a command line, to
# the one step that needs it. None is ever echoed, and there is no `set -x`. (The container's
# first process keeps its initial environment, so /proc/1/environ still holds them while the task
# runs.)
#
# MIGRATE_TASK_ROOT exists for the test (apps/api/test/migrate-task.test.ts); the image is /repo.
set -eu

root="${MIGRATE_TASK_ROOT:-/repo}"

for v in DB_USER DB_PASSWORD DB_HOST DB_PORT DB_NAME DB_SSLMODE SCAN_SERVICE_TOKEN; do
  eval "test -n \"\${$v:-}\"" || { echo "migrate-task: $v is empty" >&2; exit 1; }
done

scan_token="$SCAN_SERVICE_TOKEN"
unset SCAN_SERVICE_TOKEN
bootstrap_email="${BOOTSTRAP_EMAIL:-}"
unset BOOTSTRAP_EMAIL
app_dsn="${API_DATABASE_URL:-}"
unset API_DATABASE_URL
worker_dsn="${WORKER_DATABASE_URL:-}"
unset WORKER_DATABASE_URL

# One DSN without the other is a half-configured environment, not a request to skip. Skipping
# would leave one role unmade and the failure would surface as a connection error from whichever
# service happened to start first.
if [ -n "$app_dsn" ] && [ -z "$worker_dsn" ]; then
  echo "migrate-task: API_DATABASE_URL is set but WORKER_DATABASE_URL is empty" >&2; exit 1
fi
if [ -z "$app_dsn" ] && [ -n "$worker_dsn" ]; then
  echo "migrate-task: WORKER_DATABASE_URL is set but API_DATABASE_URL is empty" >&2; exit 1
fi

export DATABASE_URL="postgres://$DB_USER:$DB_PASSWORD@$DB_HOST:$DB_PORT/$DB_NAME?sslmode=$DB_SSLMODE"

cd "$root/packages/db"
node --import tsx src/cli.ts

if [ -n "$app_dsn" ]; then
  echo '{"msg":"migrate_task.login_roles.run","note":"the DSNs are not logged"}'
  API_DATABASE_URL="$app_dsn" WORKER_DATABASE_URL="$worker_dsn" \
    node --import tsx src/login-roles-cli.ts
else
  echo '{"msg":"migrate_task.login_roles.skipped","reason":"API_DATABASE_URL and WORKER_DATABASE_URL are unset; the login roles are left as they are"}'
fi
app_dsn=""
worker_dsn=""

cd "$root/apps/api"
if [ -n "$bootstrap_email" ]; then
  echo '{"msg":"migrate_task.bootstrap.run","note":"BOOTSTRAP_EMAIL is set; the address is not logged"}'
  BOOTSTRAP_EMAIL="$bootstrap_email" node --import tsx src/bootstrap-cli.ts
else
  echo '{"msg":"migrate_task.bootstrap.skipped","reason":"BOOTSTRAP_EMAIL is unset; existing operators are left as they are"}'
fi
bootstrap_email=""

SERVICE_TOKEN="$scan_token" exec node --import tsx src/service-token-cli.ts \
  ensure scan-worker scan_service scan_result
