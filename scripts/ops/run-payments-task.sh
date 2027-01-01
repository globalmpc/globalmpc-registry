#!/usr/bin/env bash
set -euo pipefail

stack="${1:?Pass the Payments stack name}"
prefix=Migration
container=Migrate
override=()
migration_command='["node","packages/payments-core/src/migrate.mjs"]'
case "${2:-}" in
  --promote)
    migration_command='["node","packages/payments-core/src/migrate.mjs","--promote"]'
    ;;
  --check-signer)
    prefix=RelayerCheck
    container=Relayer
    override=(--overrides '{"containerOverrides":[{"name":"Relayer","command":["node","apps/payments-relayer/src/check-signer.mjs"]}]}')
    ;;
  '')
    ;;
  *)
    echo "Unknown Payments task mode" >&2
    exit 1
    ;;
esac
if [ "$prefix" = Migration ]; then
  rollout_id="${PAYMENTS_ROLLOUT_ID:?Set the deployment identifier used for both stage and promotion}"
  override=(--overrides "$(jq -cn --arg id "$rollout_id" --argjson command "$migration_command"     '{containerOverrides:[{name:"Migrate",command:$command,environment:[{name:"PAYMENTS_ROLLOUT_ID",value:$id}]}]}')")
fi
outputs=$(aws cloudformation describe-stacks --stack-name "$stack" --query 'Stacks[0].Outputs' --output json)
output() {
  jq -er --arg key "$1" '.[] | select(.OutputKey == $key) | .OutputValue | select(length > 0)' <<< "$outputs"
}
cluster=$(output "${prefix}Cluster")
definition=$(output "${prefix}Task")
subnets=$(output "${prefix}SubnetIds")
group=$(output "${prefix}SecurityGroup")
network=$(jq -cn --arg subnets "$subnets" --arg group "$group" \
  '{awsvpcConfiguration:{subnets:($subnets|split(",")),securityGroups:[$group],assignPublicIp:"DISABLED"}}')
run=$(aws ecs run-task --cluster "$cluster" --task-definition "$definition" --count 1 \
  --launch-type FARGATE --platform-version LATEST --network-configuration "$network" "${override[@]}")
if ! task=$(jq -er 'select(.failures | length == 0) | .tasks[0].taskArn' <<< "$run"); then
  jq -c '.failures' <<< "$run" >&2
  exit 1
fi
echo "Payments ECS task: $task"
if ! aws ecs wait tasks-stopped --cluster "$cluster" --tasks "$task"; then
  echo "Payments task completion is unknown: $task" >&2
  exit 1
fi
result=$(aws ecs describe-tasks --cluster "$cluster" --tasks "$task" --output json)
if ! jq -e --arg container "$container" '.tasks[0] | select(.lastStatus == "STOPPED") | .containers[] | select(.name == $container) | .exitCode == 0' <<< "$result" > /dev/null; then
  jq -c '.tasks[0] | {stopCode,stoppedReason,containers:[.containers[]|{name,exitCode,reason}]}' <<< "$result" >&2
  exit 1
fi
