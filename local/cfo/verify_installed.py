#!/usr/bin/env python3
"""Verify installed stored reads without collection, sends or financial writes.

Output contains schema/status/count evidence only, never financial amounts,
account names, source payloads or transaction IDs.
"""
import argparse
from collections import Counter
import hashlib
import json
import os
from pathlib import Path
import runpy

import cfo_mcp as bridge


def canonical(value):
    if isinstance(value, dict):
        return {key: canonical(item) for key, item in value.items() if key != "queried_at"}
    if isinstance(value, list):
        return [canonical(item) for item in value]
    return value


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data", type=Path, required=True)
    args = parser.parse_args()
    os.environ["HOME"] = str(bridge.HOME)
    bridge.DATA = str(args.data)
    module = runpy.run_path(str(args.data))
    results = []
    overview = None
    for section in bridge.NATIVE_SECTIONS:
        expected = module["query"](module["STATE"], section)
        actual = bridge.query(section)
        selected = actual.get("evidence") if actual.get("read_is_evidence") else actual.get("read")
        matched = actual.get("status") != "blocked" and canonical(selected) == canonical(expected)
        results.append({"section": section, "matches_installed_read": matched,
                        "bridge_status": actual["status"], "schema_version": expected.get("schema_version"),
                        "as_of": expected.get("as_of"), "bytes": len(json.dumps(expected).encode())})
        if section == "overview":
            overview = expected
    household = overview["household"]
    cash = household.get("cash", {})
    accounts = [row for report in household.get("reconciliation", []) for row in report.get("accounts", [])]
    statuses = Counter(row.get("status", "unknown") for row in accounts)
    observations = cash.get("bank_observations", {}).get("observations", [])
    bundle_names = ('cfo-data', 'coverage_data.py', 'live_inputs.py', 'verification_data.py', 'fixture_alerts.py', 'activity_data.py')
    bundle_files = {name: hashlib.sha256((args.data.parent / name).read_bytes()).hexdigest() for name in bundle_names}
    bundle_sha256 = hashlib.sha256(json.dumps(bundle_files, sort_keys=True).encode()).hexdigest()
    evidence = {"release_sha256": hashlib.sha256(args.data.read_bytes()).hexdigest(),
                "release_bundle_sha256": bundle_sha256, "release_file_sha256": bundle_files,
                "reads": results, "all_matched": all(row["matches_installed_read"] for row in results),
                "installed_source_limits": {
                    "coverage_status": overview["coverage"].get("status"),
                    "aggregate_available_cash_known": cash.get("available_cash") is not None,
                    "aggregate_30_day_low_known": cash.get("projected_30_day_low") is not None,
                    "bank_artifact_observations": len(observations),
                    "current_available_artifact_observations": sum(row.get("current_available_cash") is not None for row in observations),
                    "forecast_account_statuses": dict(Counter(row.get("status", "unknown") for row in cash.get("forecast_accounts", []))),
                    "bank_current_available_accounts": sum(row.get("current_available_cash") is not None for row in cash.get("forecast_accounts", [])),
                    "conditional_scenario_count": sum(len(row.get('partial_scenarios', [])) for row in cash.get('forecast_accounts', [])),
                    "conditional_scenarios_with_values": sum(s.get('conditional_low') is not None for row in cash.get('forecast_accounts', []) for s in row.get('partial_scenarios', [])),
                    "complete_scenario_count": sum(s.get('complete_forecast') is True for row in cash.get('forecast_accounts', []) for s in row.get('partial_scenarios', [])),
                    "unverified_account_dependencies": len(cash.get('unverified_account_dependencies', [])),
                    "unknown_earmark_accounts": sum(row.get('earmarked_cash') is None for row in cash.get('forecast_accounts', [])),
                    "observed_future_confirmed_deposits": sum(len(row.get('observed_future_confirmed_deposits', [])) for row in cash.get('forecast_accounts', [])),
                    "known_30_day_low_accounts": sum(row.get("projected_30_day_low") is not None for row in cash.get("forecast_accounts", [])),
                    "mail_artifacts_do_not_describe_all_bank_coverage": True,
                    "obligation_datasets": len(household.get("obligations", {})),
                    "position_datasets": len(household.get("wealth", {}).get("observed_positions", {})),
                    "net_worth_known": household.get("wealth", {}).get("net_worth") is not None,
                    "performance_net_of_flows_known": household.get("wealth", {}).get("performance_net_of_flows") is not None,
                    "tax_scenario_known": household.get("tax", {}).get("scenario") is not None,
                    "tax_planning_datasets": len(household.get("tax", {}).get("planning_records", {})),
                    "book_reconciliation_account_statuses": dict(statuses),
                    "independent_bank_reconciliation_or_close_claimed": False},
                "network_collection": False, "financial_writes": 0, "sends": 0}
    print(json.dumps(evidence, indent=2))
    if not evidence["all_matched"]:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
