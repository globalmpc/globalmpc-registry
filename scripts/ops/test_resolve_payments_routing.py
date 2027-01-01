import importlib.util
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import call, patch

spec = importlib.util.spec_from_file_location("routing", Path(__file__).with_name("resolve-payments-routing.py"))
routing = importlib.util.module_from_spec(spec)
spec.loader.exec_module(routing)


class RoutingTests(unittest.TestCase):
    def test_listener_priority_during_stack_recovery(self):
        stack = "GlobalmpcRegistryPaymentsDevelop"
        for status, expected, reuse in [
            (None, "24001", False),
            ("DELETE_COMPLETE", "24001", False),
            ("ROLLBACK_COMPLETE", "24001", False),
            ("UPDATE_ROLLBACK_COMPLETE", "24005", True),
            ("CREATE_COMPLETE", "24005", True),
        ]:
            with self.subTest(status=status), TemporaryDirectory() as directory:
                output = Path(directory) / "github-env"
                env = {
                    "environment": "develop",
                    "GITHUB_ENV": str(output),
                    "FOUNDATION_STACK_NAME": "Foundation",
                    "FOUNDATION_LISTENER_ID": "Ssl",
                    "PAYMENTS_MERCHANT_SECURITY_GROUP_ID": "sg-test",
                }
                stacks = [{"StackName": "GlobalmpcRegistryPaymentsProduction", "StackStatus": "CREATE_COMPLETE"}]
                if status:
                    stacks.append({"StackName": stack, "StackStatus": status})
                responses = [
                    {"Exports": [{"Name": "FoundationSslListenerArn", "Value": "listener"}]},
                    {"Rules": [{"RuleArn": "other", "Priority": "24000"}, {"RuleArn": "payments", "Priority": "24005"}]},
                    stacks,
                    {"StackResourceSummaries": [{
                        "LogicalResourceId": "SessionApiRule123",
                        "ResourceType": "AWS::ElasticLoadBalancingV2::ListenerRule",
                        "PhysicalResourceId": "payments",
                    }]},
                ]
                with (
                    patch.dict(os.environ, env, clear=True),
                    patch.object(routing, "aws", side_effect=responses) as api,
                    patch.object(routing, "resolve_egress_subnets", return_value=["subnet-test"]),
                ):
                    routing.main()

                self.assertIn(f"PAYMENTS_ALB_RULE_PRIORITY={expected}", output.read_text().splitlines())
                lookups = [c for c in api.call_args_list if c.args[:2] == ("cloudformation", "list-stack-resources")]
                lookup = call("cloudformation", "list-stack-resources", "--stack-name", stack)
                self.assertEqual(lookups, [lookup] if reuse else [])


if __name__ == "__main__":
    unittest.main()
