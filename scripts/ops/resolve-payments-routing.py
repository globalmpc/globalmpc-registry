"""Resolve Payments routing from the Registry and foundation stacks."""
import json
import os
import subprocess


def aws(*args):
    result = subprocess.run(
        ["aws", *args, "--output", "json"], capture_output=True, text=True, check=True
    )
    return json.loads(result.stdout)


def matching_value(values, key, description):
    if len(values) != 1:
        raise ValueError(f"Expected exactly one {description}")
    return values[0][key]


def resolve_egress_subnets(group):
    vpc_id = matching_value(
        aws("ec2", "describe-security-groups", "--group-ids", group)["SecurityGroups"],
        "VpcId", "Registry API VPC",
    )
    subnets = aws("ec2", "describe-subnets", "--filters", f"Name=vpc-id,Values={vpc_id}")["Subnets"]
    tables = aws("ec2", "describe-route-tables", "--filters", f"Name=vpc-id,Values={vpc_id}")["RouteTables"]
    default_table = next(table for table in tables if any(association.get("Main") for association in table["Associations"]))
    subnet_tables = {
        association["SubnetId"]: table
        for table in tables for association in table["Associations"] if "SubnetId" in association
    }
    by_zone = {}
    for subnet in sorted(subnets, key=lambda item: item["SubnetId"]):
        subnet_id = subnet["SubnetId"]
        table = subnet_tables.get(subnet_id, default_table)
        if subnet["State"] == "available" and not subnet["MapPublicIpOnLaunch"] and any(
            route.get("DestinationCidrBlock") == "0.0.0.0/0" and route.get("State") == "active"
            and route.get("NatGatewayId") for route in table["Routes"]
        ):
            by_zone.setdefault(subnet["AvailabilityZone"], subnet_id)
    if not by_zone:
        raise ValueError("Payments needs a private subnet with an active NAT route in the Registry VPC")
    return sorted(by_zone.values())


def main():
    target = os.environ["environment"]
    suffix = {"develop": "Develop", "production": "Production"}[target]
    registry_prefix = os.environ.get("REGISTRY_STACK_PREFIX") or "GlobalmpcRegistry"
    merchant_group = os.environ.get("PAYMENTS_MERCHANT_SECURITY_GROUP_ID")
    if not merchant_group:
        api_resources = aws(
            "cloudformation", "list-stack-resources",
            "--stack-name", f"{registry_prefix}Api{suffix}",
        )["StackResourceSummaries"]
        merchant_group = matching_value([
            item for item in api_resources
            if item["ResourceType"] == "AWS::EC2::SecurityGroup"
            and item["LogicalResourceId"].startswith("ApiApiFargateServiceSecurityGroup")
        ], "PhysicalResourceId", "Registry API security group")

    priority = os.environ.get("PAYMENTS_ALB_RULE_PRIORITY")
    if not priority:
        exports = aws("cloudformation", "list-exports")["Exports"]
        listener_export = os.environ["FOUNDATION_STACK_NAME"] + os.environ["FOUNDATION_LISTENER_ID"] + "ListenerArn"
        listener = matching_value([
            item for item in exports if item["Name"] == listener_export
        ], "Value", "foundation HTTPS listener")
        rules = aws("elbv2", "describe-rules", "--listener-arn", listener)["Rules"]
        stack = f"GlobalmpcRegistryPayments{suffix}"
        created = aws("cloudformation", "list-stacks", "--query", "StackSummaries")
        # CDK recreates failed initial deployments. Update rollbacks still own their listener rule.
        deployed = any(
            row["StackName"] == stack and row["StackStatus"] not in {"DELETE_COMPLETE", "ROLLBACK_COMPLETE"}
            for row in created
        )
        if deployed:
            resources = aws("cloudformation", "list-stack-resources", "--stack-name", stack)["StackResourceSummaries"]
            rule = matching_value([
                row for row in resources if row["ResourceType"] == "AWS::ElasticLoadBalancingV2::ListenerRule"
                and row["LogicalResourceId"].startswith("SessionApiRule")
            ], "PhysicalResourceId", "existing Payments HTTPS listener rule")
            priority = matching_value([
                row for row in rules if row["RuleArn"] == rule
            ], "Priority", "current Payments HTTPS rule priority")
        else:
            used = {str(rule["Priority"]) for rule in rules}
            priority = next((str(candidate) for candidate in range(24000, 25000) if str(candidate) not in used), None)
            if priority is None:
                raise ValueError("No available ALB rule priority in the Payments range")

    if not merchant_group.startswith("sg-") or not str(priority).isdigit():
        raise ValueError("Invalid Payments routing identifiers")
    egress_subnets = ",".join(resolve_egress_subnets(merchant_group))
    with open(os.environ["GITHUB_ENV"], "a", encoding="utf-8") as github_env:
        github_env.write(f"PAYMENTS_MERCHANT_SECURITY_GROUP_ID={merchant_group}\n")
        github_env.write(f"PAYMENTS_ALB_RULE_PRIORITY={priority}\n")
        github_env.write(f"PAYMENTS_EGRESS_SUBNET_IDS={egress_subnets}\n")


if __name__ == "__main__":
    main()
