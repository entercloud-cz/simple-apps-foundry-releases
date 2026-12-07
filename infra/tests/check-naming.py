#!/usr/bin/env python3
"""Naming module tests (ADR-0020, backlog US03.01, US03.02).

1. Builds infra/modules/naming/naming.bicep and infra/tests/naming.tests.bicep to ARM JSON
   (`az bicep build`), so the module compiles with the repo's linter settings.
2. Evaluates the test matrix locally with `bicep snapshot` (the deployment engine's own
   expression evaluator: format/take/replace/uniqueString/fail run exactly as in Azure; no
   Azure access, no login). The inputs are the cases of the shared test vectors,
   infra/tests/naming-vectors.json.
3. Asserts every name against two oracles. The patterns in `expected()` (prefix `contoso`,
   environments `nonprod`/`prod`, slug `hotel-inventory`, a 20-character slug and the maximum
   input lengths prefix 8, env 8, slug 20, job key 6) hold the structure; hash parts (h6, h5)
   are asserted for length and charset, for being the same across one app's names, and for
   changing with `generation`. The shared vectors hold the exact names, hashes included, and
   the TypeScript ports (portal/shared, platform CLI) are tested against the same file, so
   Bicep and TypeScript cannot drift. A name the module computes without a vector, or a vector
   without a name, fails. After a deliberate change to naming.bicep, review it and regenerate
   the vectors' `names` with `python3 infra/tests/check-naming.py --update-vectors`.
4. Asserts every name stays within its Azure limit and character rules, including the
   24-character Key Vault limit, and that the public and private environment vault differ.
   The platform registry (ADR-0035) never equals the app registry of the same prefix and
   environment, and its hash differs from the app's h6.
   Custom role definition GUIDs (app-deployer, app-environment-joiner, entra-deployment-operator,
   platform-job-secret-writer) are GUIDs, distinct, and depend on the prefix only.
   Portal names (ADR-0036, ADR-0025, ADR-0038): the portal RG, Container App and PostgreSQL server
   (with its own hash and private endpoint), and the portal network (mode token `portal`), distinct
   from every network-mode and app name of the same environment; the deployment
   pep-portal-{slug}-{env} of an app vault's portal-side private endpoint differs from every other
   deployment name.
   The hosted portal demo (ADR-0079): its resource group, CAE and Container App differ from every other;
   its names in shared scopes (Front Door objects og-, orig-, route-portal-{env}--demo, the registration's
   uniqueName and deployment, the DNS owner mark portal--demo) hold `--`, which no slug or environment
   name has, and its Easy Auth secret is easyauth-portal, the reserved slug's.
   Capacity cells (ADR-0053): cell 01 keeps today's CAE, subnet, NSG and job names; a later cell's
   names (suffix -c{cell}) differ from every existing name.
   Front Door per app (ADR-0010, amended 2026-11-01): the deployment fd-{slug}-{env} and the DNS
   record names of a host in its zone (CNAME and _dnsauth TXT, relative to the zone).
   Entra uniqueName per incarnation (ADR-0061): {prefix}-{slug}-{env} for incarnation 0 (unchanged for
   every existing app), {prefix}-{slug}-{env}--i{n} above it; only an incarnation above 0 has `--`.
5. Negative cases (the vectors' `invalid` list; the TypeScript ports must reject the same inputs):
   invalid inputs must stop evaluation with a `naming:` fail() message. The
   `portal` token is accepted only by the network-name functions (not by managedEnvironment). A host
   outside its DNS zone or at the zone apex has no record name.
6. Injectivity (ADR-0052, app availability isolation): the vectors' `confusable` pairs are two apps of
   one environment with confusable slugs (ab-cd / a-bcd, hotel-inventory / hotelinventory, the same
   first 16 compact characters) and hosts (x-y.zone / x.y.zone), and one pair of two environments for
   the incarnation suffix (orders in nonprod with incarnation 1 / orders-nonprod in an environment named
   i1: with a single hyphen both registrations would be contoso-orders-nonprod-i1). Exactly the names each pair lists in
   `collisions` may be equal, and each must have its reason in `knownNonInjective`; any other equal
   name fails. Names that differ only through h6 are printed (the hash keeps them apart).

7. The environment's naming input (ADR-0084): the vectors hold the legacy convention (no `azureNames`: every name as before
   the ADR; the older functions are all deleted, ADR-0084 W3 and W5), the role convention for an environment that
   hosts apps (a token that is its name, and one that isn't) and for the platform environment, and the prefix `saf`.
   `expected()` is the oracle of all three, including which value each name follows: the naming input, the token or the
   logical name (section 5). A function that takes an environment and isn't classified (CLASSIFICATION) fails, and so does
   an exported function that no test calls. The refused words (section 4) are derived from the name patterns of naming.bicep
   and held equal to the copies in the schema, the CLI and the portal. Worst-case vectors per role (prefix 8, token 8,
   slug 20, job key 6) hold the lengths of section 3's tables. The environment pairs (the platform environment and an app
   environment of one token, two app environments of one subscription, a legacy and a role-convention environment) share no
   name except the listed ones (`knownEnvironmentCollisions`), and the alphanumeric joins (registries, vaults) are the same
   string only up to a hash. `--print-refused` prints the derived list.

Usage: python3 infra/tests/check-naming.py [--update-vectors | --print-refused]   (needs Azure CLI with Bicep >= 0.46, Python 3.10+)
Exit code 0 = all checks passed.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
# The negative cases' snapshots run this many at a time (SAF_INFRA_WORKERS, default: one per CPU).
WORKERS = max(1, int(os.environ.get("SAF_INFRA_WORKERS") or os.cpu_count() or 1))
NAMING = REPO / "infra" / "modules" / "naming" / "naming.bicep"
TESTS = REPO / "infra" / "tests" / "naming.tests.bicep"
VECTORS = REPO / "infra" / "tests" / "naming-vectors.json"

SNAPSHOT_SUB = "00000000-0000-0000-0000-00000000a001"
HASH = "[a-z0-9]"
GUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
CUSTOM_ROLE_KEYS = ("customRoleAppDeployer", "customRoleAppEnvironmentJoiner", "customRoleEntraDeploymentOperator",
                    "customRolePlatformJobSecretWriter", "customRoleGithubAppKeySigner",
                    "customRolePlatformDeploymentOperator")

failures: list[str] = []


def check(cond: bool, msg: str) -> None:
    if not cond:
        failures.append(msg)


def bicep_binary() -> str:
    """`bicep snapshot` isn't exposed through `az bicep`; use the binary az installed."""
    for candidate in (shutil.which("bicep"), str(Path.home() / ".azure" / "bin" / "bicep")):
        if candidate and Path(candidate).is_file():
            return candidate
    sys.exit("check-naming: bicep CLI not found (run `az bicep install`).")


def az_build(path: Path, outdir: Path) -> None:
    result = subprocess.run(
        ["az", "bicep", "build", "--file", str(path), "--outdir", str(outdir)],
        capture_output=True, text=True,
    )
    errors = [l for l in result.stderr.splitlines() if ": Error " in l or l.startswith("ERROR")]
    check(result.returncode == 0 and not errors, f"az bicep build {path.name} failed:\n{result.stderr}")


def snapshot(workdir: Path, params_text: str, name: str = "case") -> tuple[int, dict | None, str]:
    """Write <name>.bicepparam next to the copied test template and snapshot it (a name per parallel case)."""
    param_file = workdir / "infra" / "tests" / f"{name}.bicepparam"
    param_file.write_text(params_text)
    out_file = param_file.with_suffix(".snapshot.json")
    if out_file.exists():
        out_file.unlink()
    result = subprocess.run(
        [bicep_binary(), "snapshot", str(param_file), "--subscription-id", SNAPSHOT_SUB,
         "--location", "westeurope"],
        capture_output=True, text=True,
    )
    data = json.loads(out_file.read_text()) if result.returncode == 0 and out_file.exists() else None
    return result.returncode, data, result.stdout + result.stderr


# ---------------------------------------------------------------------------------------------
# Expected names. {h6}/{h5} stand for hash parts (asserted by shape and consistency).
# ---------------------------------------------------------------------------------------------

def github_app(login: str, prefix: str, role: str) -> str:
    """{prefix}-{org}-{role} in at most 34 characters (GitHub's limit): a long login loses its end and a hyphen there."""
    head, suffix = f"{prefix}-", f"-{role}"
    return head + login[:34 - len(head) - len(suffix)].rstrip("-") + suffix


def expected(prefix: str, env: str, slug: str, job: str, host: str, incarnation: int = 0,
             convention: str = "legacy", role: str = "apps", token: str | None = None) -> dict[str, str]:
    """The names of one environment, from the ADR-0020 and ADR-0084 patterns, independent of naming.bicep.

    `env` is the environment's logical name (names in scopes the environments share), `token` its effective token (the
    environment's own names and the names that keep their form with it): a legacy environment's name, or the role
    convention's token. `convention` and `role` are the environment's naming input: the role convention puts
    {role}-{token} where a legacy name has {env} (R1, R2), the legacy convention returns every name as before.
    """
    tok = env if token is None else token
    legacy = convention == "legacy"
    plat = role == "platform"
    seg = tok if legacy else f"{role}-{tok}"       # in a hyphenated name
    joined = tok if legacy else f"{role}{tok}"     # in a name that joins its parts
    sc = slug.replace("-", "")
    logical_plat = "platform" if plat else f"platform-{env}"
    exp: dict[str, str] = {
        # the environment's own names (ADR-0084 section 3): the naming input
        "environmentResourceGroup": f"rg-{prefix}-platform-{tok}" if legacy else f"rg-{prefix}-{seg}",
        "environmentIdentitiesResourceGroup": f"rg-{prefix}-identities-{seg}",
        "environmentProvisioningIdentity": f"id-{prefix}-provisioning-{seg}",
        "environmentJobIdentityRecov": f"id-{prefix}-recov-{seg}",
        "environmentJobIdentityDbinit": f"id-{prefix}-dbinit-{seg}",
        "environmentJobIdentityKvset": f"id-{prefix}-kvset-{seg}",
        "environmentLogAnalyticsWorkspace": f"log-{prefix}-{seg}",
        "environmentDiagnosticSetting": f"diag-{prefix}-{seg}",
        "environmentActionGroup": f"ag-{prefix}-platform-{tok}" if legacy else f"ag-{prefix}-{seg}",
        "environmentActionGroupShortName": f"{'p' if legacy else role[0]}-{prefix[:5]}-{tok[:4]}",
        "environmentContainerRegistry": f"cr{prefix}{joined}{{h6p}}",
        "environmentBackupVault": f"bvault-{prefix}-{seg}",
        "environmentFrontDoorProfile": f"afd-{prefix}-{seg}",
        "environmentFrontDoorEndpoint": f"fde-{prefix}-{seg}",
        "environmentFrontDoorWafPolicy": f"waf{prefix}{joined}",
        "environmentFrontDoorSecurityPolicy": f"secp-{prefix}-{seg}",
        "environmentDeployment": f"platform-{prefix}-{tok}" if legacy else f"environment-{prefix}-{seg}",
        "bootstrapDeployment": f"bootstrap-{prefix}-{seg}",
        # R4: the vault keeps its form; its hash is seeded with the identities group's name, which holds the role
        "environmentGithubAppKeysVault": f"kv{prefix}gha{{h6g}}",
        "entraAuditDeployment": f"entra-audit-{prefix}",
        "dnsZoneResourceGroup": f"rg-{prefix}-dns",
        # the portal host's registrations and records (section 9): a legacy host keeps {prefix}-portal-{env}
        "hostPortalEntraApplicationUniqueName": f"{prefix}-portal-{tok}" if legacy else f"{prefix}-portal",
        "hostPortalCliEntraApplicationUniqueName": f"{prefix}-portal-{tok}--cli" if legacy else f"{prefix}-portal--cli",
        "hostDemoEntraApplicationUniqueName": f"{prefix}-portal-{env}--demo" if legacy else f"{prefix}-portal--demo",
        "hostPortalEntraDeployment": f"entra-portal-{tok}" if legacy else "entra-portal",
        "hostDemoEntraDeployment": f"entra-portal-{env}--demo" if legacy else "entra-portal--demo",
        # the portal (R3: its names keep their form with the token)
        "caePortal": f"cae-{prefix}-portal-{tok}",
        "portalResourceGroup": f"rg-{prefix}-portal-{tok}",
        "portalContainerApp": f"ca-{prefix}-portal",
        "portalPostgresServer": f"pgsql-{prefix}-portal-{tok}-{{h6d}}",
        "portalPostgresDatabase": "portal",
        "pepPortalPostgres": f"pep-pgsql-{prefix}-portal-{tok}-{{h6d}}",
        "portalSqlServer": f"sql-{prefix}-portal-{tok}-{{h6d}}",
        "portalSqlDatabase": "portal",
        "pepPortalSql": f"pep-sql-{prefix}-portal-{tok}-{{h6d}}",
        "vnetPortal": f"vnet-{prefix}-portal-{tok}",
        "snetCaePortal": f"snet-{prefix}-cae-portal-{tok}",
        "snetPepPortal": f"snet-{prefix}-pep-portal-{tok}",
        "nsgCaePortal": f"nsg-{prefix}-cae-portal-{tok}",
        "nsgPepPortal": f"nsg-{prefix}-pep-portal-{tok}",
        "natGatewayPortal": f"ng-{prefix}-portal-{tok}",
        "natPublicIpPortal01": f"pip-{prefix}-ng-portal-{tok}-01",
        "dnsZoneLinkPortal": f"link-vnet-{prefix}-portal-{tok}",
        "envVaultPublic": f"kv{prefix}{tok}p{{h5}}",
        "envVaultPrivate": f"kv{prefix}{tok}n{{h5}}",
        "envVaultPrivateNextGeneration": f"kv{prefix}{tok}n{{h5}}",
        "envVaultPrivatePepHyb": f"pep-kv{prefix}{tok}n{{h5}}-hyb",
        "platformJobDbinitExt": f"caj-{prefix}-dbinit-ext",
        "platformJobKvsetExt": f"caj-{prefix}-kvset-ext",
        "platformJobKvsetHyb": f"caj-{prefix}-kvset-hyb",
        # capacity cells (ADR-0053): cell 01 keeps the names above, a later cell (02 in the vectors) gets -c02
        "platformJobKvsetExtCell01": f"caj-{prefix}-kvset-ext",
        "platformJobKvsetExtCell": f"caj-{prefix}-kvset-ext-c02",
        "platformJobDbinitHybCell": f"caj-{prefix}-dbinit-hyb-c02",
        "entraProvisioningIdentity": f"id-{prefix}-entra-provisioning",
        "adoAutomationIdentity": f"id-{prefix}-ado-automation",
        "githubAutomationIdentity": f"id-{prefix}-github-automation",
        "githubAppKeySignerRoleName": f"GitHub App Key Signer ({prefix})",
        "platformDeploymentOperatorRoleName": f"Platform Deployment Operator ({prefix})",
        "portalIdentity": f"id-{prefix}-portal",
        "identitiesLock": f"lock-{prefix}-identities-readonly",
        "entraResourceGroup": f"rg-{prefix}-entra",
        "entraAuditAlertTier0": f"alert-{prefix}-entra-tier0",
        "entraAuditAlertConsent": f"alert-{prefix}-entra-consent",
        "instanceServiceConnection": "sc-platform-ado",
        "entraServiceConnection": "sc-platform-entra",
        "frontDoorPortalOriginGroup": f"og-portal-{tok}",
        "frontDoorPortalOrigin": f"orig-portal-{tok}",
        "frontDoorPortalRoute": f"route-portal-{tok}",
        "portalDeployment": f"portal-{prefix}-{tok}",
        "demoEasyAuthSecret": "easyauth-portal",
        "demoDnsOwner": "portal--demo",
        "appDeployerRoleName": f"App Deployer ({prefix})",
        "appEnvironmentJoinerRoleName": f"App Environment Joiner ({prefix})",
        "entraDeploymentOperatorRoleName": f"Entra Deployment Operator ({prefix})",
        "platformJobSecretWriterRoleName": f"Platform Job Secret Writer ({prefix})",
        # the names in scopes the environments share take the logical name (section 5); the platform environment's drop
        # the doubled word (section 7)
        "provisioningServiceConnection": "sc-platform-provisioning" if plat else f"sc-platform-provisioning-{env}",
        "adoPlatformPipeline": "environment" if plat else f"platform-{env}",
        "adoPlatformEnvironment": logical_plat,
        # GitHub (ADR-0081 section 3): organisation names with the prefix, repository-local ones without.
        "githubPlatformConfigRepository": f"{prefix}-platform-config",
        "githubCoreRepository": f"{prefix}-core",
        "githubPlatformTeam": f"{prefix}-platform",
        "githubPlatformEnvironment": logical_plat,
        "githubPlatformPlanEnvironment": "platform-plan" if plat else f"platform-{env}-plan",
        "githubPlatformCredential": "github-platform" if plat else f"github-platform-{env}",
        "githubPlatformPlanCredential": "github-platform-plan" if plat else f"github-platform-{env}-plan",
        "githubWorkflowsRuleset": f"{prefix}-workflows",
        "githubPlatformConfigRuleset": f"{prefix}-platform-config",
        "githubPlatformConfigReviewRuleset": f"{prefix}-platform-config-review",
        "githubCoreTagsRuleset": f"{prefix}-core-tags",
        "githubCoreTagCreationRuleset": f"{prefix}-core-tag-creation",
        "githubCallerFile": ".github/workflows/saf-delivery.yml",
        "githubInstanceProperty": "saf-instance",
        "githubAppAutomation": github_app("contoso-it", prefix, "automation"),
        "githubAppPortal": github_app("contoso-it", prefix, "portal"),
        "githubAppAutomationLongOrganization": github_app("contoso-eu-holding-west", prefix, "automation"),
        "githubAppPortalLongOrganization": github_app("contoso-eu-holding-west", prefix, "portal"),
        "githubPlatformWorkflow": f"contoso-it/{prefix}-core/.github/workflows/saf-platform.yml",
        "githubAppKeyAutomation": "github-app-automation",
        "githubAppKeyPortal": "github-app-portal",
    }
    if role == "apps":
        # network modes, the demo, an app's names (R3: the token), the Entra records (the logical name)
        exp.update({
            "privateDnsResourceGroupExt": f"rg-{prefix}-dns-ext-{tok}",
            "privateDnsResourceGroupHyb": f"rg-{prefix}-dns-hyb-{tok}",
            "caeExt": f"cae-{prefix}-ext-{tok}",
            "caeHyb": f"cae-{prefix}-hyb-{tok}",
            "caeInt": f"cae-{prefix}-int-{tok}",
            "caeByMode": f"cae-{prefix}-ext-{tok}",
            "vnetExt": f"vnet-{prefix}-ext-{tok}",
            "vnetHyb": f"vnet-{prefix}-hyb-{tok}",
            "snetCaeExt": f"snet-{prefix}-cae-ext-{tok}",
            "snetPepHyb": f"snet-{prefix}-pep-hyb-{tok}",
            "nsgCaeHyb": f"nsg-{prefix}-cae-hyb-{tok}",
            "nsgPepExt": f"nsg-{prefix}-pep-ext-{tok}",
            "natGatewayExt": f"ng-{prefix}-ext-{tok}",
            "natPublicIp01": f"pip-{prefix}-ng-ext-{tok}-01",
            "natPublicIp16": f"pip-{prefix}-ng-ext-{tok}-16",
            "hubPeeringHyb": f"peer-{prefix}-hyb-{tok}-to-hub",
            "dnsZoneLinkHyb": f"link-vnet-{prefix}-hyb-{tok}",
            "caeExtCell01": f"cae-{prefix}-ext-{tok}",
            "caeExtCell": f"cae-{prefix}-ext-{tok}-c02",
            "caeHybCell": f"cae-{prefix}-hyb-{tok}-c02",
            "snetCaeExtCell01": f"snet-{prefix}-cae-ext-{tok}",
            "snetCaeHybCell": f"snet-{prefix}-cae-hyb-{tok}-c02",
            "nsgCaeHybCell01": f"nsg-{prefix}-cae-hyb-{tok}",
            "nsgCaeHybCell": f"nsg-{prefix}-cae-hyb-{tok}-c02",
            "githubAppEnvironment": env,
            "githubEntraEnvironment": f"platform-entra-{env}",
            "entraEnvironmentResourceGroup": f"rg-{prefix}-entra-{env}",
            # The hosted portal demo (ADR-0079), R3.
            "demoResourceGroup": f"rg-{prefix}-demo-{tok}",
            "caeDemo": f"cae-{prefix}-demo-{tok}",
            "demoContainerApp": f"ca-{prefix}-demo-{tok}",
            "demoIdentity": f"id-{prefix}-demo-{tok}",
            "demoDeployment": f"demo-{prefix}-{tok}",
            "frontDoorDemoOriginGroup": f"og-portal-{tok}--demo",
            "frontDoorDemoOrigin": f"orig-portal-{tok}--demo",
            "frontDoorDemoRoute": f"route-portal-{tok}--demo",
            # app
            "appResourceGroup": f"rg-{prefix}-app-{slug}-{tok}",
            "slugCompact": sc,
            "hash6": "{h6}",
            "containerApp": f"ca-{slug}",
            "containerAppJob": f"caj-{slug}-{job}",
            "runtimeIdentity": f"id-{prefix}-{slug}-run-{tok}",
            "deliveryIdentity": f"id-{prefix}-{slug}-deploy-{tok}",
            "easyAuthIdentity": f"id-{prefix}-{slug}-auth-{tok}",
            "deliveryFederatedCredential": f"fic-ado-{slug}-{env}",
            "containerRegistry": f"cr{prefix}{sc}{tok}{{h6}}",
            "appKeyVault": f"kv{sc[:16]}{{h6}}",
            "appKeyVaultNextGeneration": f"kv{sc[:16]}{{h6next}}",
            "storageAccount": f"st{sc[:16]}{{h6}}",
            "websiteStorageAccount": f"web{sc[:15]}{{h6}}",
            "websiteDraftStorageAccount": f"draft{sc[:13]}{{h6}}",
            "websiteReleaseContainer": "saf-release",
            "postgresServer": f"pgsql-{prefix}-{slug}-{tok}-{{h6}}",
            "postgresDatabase": slug.replace("-", "_"),
            "sqlServer": f"sql-{prefix}-{slug}-{tok}-{{h6}}",
            "sqlDatabase": f"sqldb-{slug}",
            "pepPostgres": f"pep-pgsql-{prefix}-{slug}-{tok}-{{h6}}",
            "pepVault": f"pep-kv{sc[:16]}{{h6}}",
            "pepSql": f"pep-sql-{prefix}-{slug}-{tok}-{{h6}}",
            "pepVaultPortal": f"pep-kv{sc[:16]}{{h6}}-portal",
            "pepStorageBlob": f"pep-st{sc[:16]}{{h6}}-blob",
            "pepStorageBlobNic": f"nic-pep-st{sc[:16]}{{h6}}-blob",
            "applicationInsights": f"appi-{slug}-{tok}",
            "actionGroup": f"ag-{slug}-{tok}",
            "actionGroupShortName": f"{sc[:7]}-{tok[:4]}",
            "metricAlertRestarts": f"alert-{slug}-restarts-{tok}",
            "metricAlertPgCredits": f"alert-{slug}-pgcredits-{tok}",
            "budget": f"budget-{slug}-{tok}",
            "registryRepository": slug,
            "easyAuthSecret": f"easyauth-{slug}",
            "frontDoorOriginGroup": f"og-{slug}-{tok}",
            "frontDoorOrigin": f"orig-{slug}-{tok}",
            "frontDoorRoute": f"route-{slug}-{tok}",
            "frontDoorCustomDomain": "cd-" + host.replace(".", "-"),
            "frontDoorValidationRecord": f"_dnsauth.{host}",
            # Every test host is in the zone contoso.com (the default dnsZone of naming.tests.bicep).
            "dnsHostRecord": host.removesuffix(".contoso.com"),
            "dnsValidationRecord": "_dnsauth." + host.removesuffix(".contoso.com"),
            "provisioningDeployment": f"lz-{slug}-{tok}",
            "releaseDeployment": f"release-{slug}",
            "frontDoorDeployment": f"fd-{slug}-{tok}",
            "entraDeployment": f"entra-{slug}-{env}",
            "entraApplicationUniqueName": f"{prefix}-{slug}-{env}" + (f"--i{incarnation}" if incarnation else ""),
            "portalEndpointDeployment": f"pep-portal-{slug}-{env}",
            "adoServiceConnection": f"sc-{slug}-{env}",
            "adoEnvironment": f"{slug}-{env}",
            "adoDeliveryPipeline": f"delivery-{slug}",
            "githubRepository": f"{prefix}-{slug}",
            "githubAppTeam": f"{prefix}-{slug}",
        })
    return exp


# Azure limits and character rules per name (Microsoft Learn resource-name rules, ADR-0020).
LOWER_ALNUM = r"[a-z0-9]"
RULES: dict[str, tuple[int, int, str]] = {
    # key: (min, max, regex the whole name must match)
    # GitHub: repository names 1-100 of [A-Za-z0-9._-]; the platform's are lower case with hyphens.
    # App names 1-34, unique across GitHub (shown lower case, spaces as hyphens).
    "githubAppAutomation": (1, 34, r"[a-z0-9][a-z0-9-]*[a-z0-9]"),
    "githubAppPortal": (1, 34, r"[a-z0-9][a-z0-9-]*[a-z0-9]"),
    "githubAppAutomationLongOrganization": (1, 34, r"[a-z0-9][a-z0-9-]*[a-z0-9]"),
    "githubAppPortalLongOrganization": (1, 34, r"[a-z0-9][a-z0-9-]*[a-z0-9]"),
    "githubRepository": (1, 100, r"[a-z0-9][a-z0-9-]*"),
    "githubPlatformConfigRepository": (1, 100, r"[a-z0-9][a-z0-9-]*"),
    "githubCoreRepository": (1, 100, r"[a-z0-9][a-z0-9-]*"),
    "githubAppTeam": (1, 100, r"[a-z0-9][a-z0-9-]*"),
    "githubPlatformTeam": (1, 100, r"[a-z0-9][a-z0-9-]*"),
    "privateDnsResourceGroupExt": (1, 90, r"[-\w.()]*[-\w()]"),
    "privateDnsResourceGroupHyb": (1, 90, r"[-\w.()]*[-\w()]"),
    "appResourceGroup": (1, 90, r"[-\w.()]*[-\w()]"),
    "entraResourceGroup": (1, 90, r"[-\w.()]*[-\w()]"),
    "entraEnvironmentResourceGroup": (1, 90, r"[-\w.()]*[-\w()]"),
    "portalResourceGroup": (1, 90, r"[-\w.()]*[-\w()]"),
    "demoResourceGroup": (1, 90, r"[-\w.()]*[-\w()]"),
    "identitiesLock": (1, 90, r"[^<>*%&:\\?.+/]*[^<>*%&:\\?.+/ ]"),
    # Federated credential names (the service connection name): 3-120, [a-zA-Z0-9-_], starting alphanumeric.
    "provisioningServiceConnection": (3, 120, r"[a-zA-Z0-9][\w-]*"),
    "instanceServiceConnection": (3, 120, r"[a-zA-Z0-9][\w-]*"),
    "entraServiceConnection": (3, 120, r"[a-zA-Z0-9][\w-]*"),
    "actionGroupShortName": (1, 12, r".+"),
    "caeExt": (2, 32, r"[a-z][a-z0-9-]*[a-z0-9]"),
    "caeHyb": (2, 32, r"[a-z][a-z0-9-]*[a-z0-9]"),
    "caeInt": (2, 32, r"[a-z][a-z0-9-]*[a-z0-9]"),
    "caePortal": (2, 32, r"[a-z][a-z0-9-]*[a-z0-9]"),
    "caeDemo": (2, 32, r"[a-z][a-z0-9-]*[a-z0-9]"),
    "vnetPortal": (2, 64, r"[a-zA-Z0-9][\w.-]*[\w]"),
    "snetCaePortal": (1, 80, r"[a-zA-Z0-9][\w.-]*[\w]"),
    "snetPepPortal": (1, 80, r"[a-zA-Z0-9][\w.-]*[\w]"),
    "nsgCaePortal": (1, 80, r"[a-zA-Z0-9][\w.-]*[\w]"),
    "nsgPepPortal": (1, 80, r"[a-zA-Z0-9][\w.-]*[\w]"),
    "natGatewayPortal": (1, 80, r"[a-zA-Z0-9][\w.-]*[\w]"),
    "natPublicIpPortal01": (1, 80, r"[a-zA-Z0-9][\w.-]*[\w]"),
    "dnsZoneLinkPortal": (1, 80, r"[a-zA-Z0-9][\w.-]*[\w]"),
    "vnetExt": (2, 64, r"[a-zA-Z0-9][\w.-]*[\w]"),
    "vnetHyb": (2, 64, r"[a-zA-Z0-9][\w.-]*[\w]"),
    "snetCaeExt": (1, 80, r"[a-zA-Z0-9][\w.-]*[\w]"),
    "snetPepHyb": (1, 80, r"[a-zA-Z0-9][\w.-]*[\w]"),
    "nsgCaeHyb": (1, 80, r"[a-zA-Z0-9][\w.-]*[\w]"),
    "nsgPepExt": (1, 80, r"[a-zA-Z0-9][\w.-]*[\w]"),
    "natGatewayExt": (1, 80, r"[a-zA-Z0-9][\w.-]*[\w]"),
    "natPublicIp16": (1, 80, r"[a-zA-Z0-9][\w.-]*[\w]"),
    "hubPeeringHyb": (1, 80, r"[a-zA-Z0-9][\w.-]*[\w]"),
    "envVaultPublic": (3, 24, r"[a-z][a-z0-9]*"),
    "envVaultPrivate": (3, 24, r"[a-z][a-z0-9]*"),
    "appKeyVault": (3, 24, r"[a-z][a-z0-9]*"),
    "appKeyVaultNextGeneration": (3, 24, r"[a-z][a-z0-9]*"),
    "storageAccount": (3, 24, r"[a-z0-9]+"),
    "websiteStorageAccount": (3, 24, r"[a-z0-9]+"),
    "websiteDraftStorageAccount": (3, 24, r"[a-z0-9]+"),
    "containerRegistry": (5, 50, r"[a-zA-Z0-9]+"),
    "containerApp": (2, 31, r"[a-z](?!.*--)[a-z0-9-]*[a-z0-9]"),
    "containerAppJob": (2, 31, r"[a-z](?!.*--)[a-z0-9-]*[a-z0-9]"),
    "portalContainerApp": (2, 31, r"[a-z](?!.*--)[a-z0-9-]*[a-z0-9]"),
    "demoContainerApp": (2, 31, r"[a-z](?!.*--)[a-z0-9-]*[a-z0-9]"),
    "demoIdentity": (3, 128, r"[a-zA-Z0-9][\w-]*"),
    "platformJobDbinitExt": (2, 31, r"[a-z](?!.*--)[a-z0-9-]*[a-z0-9]"),
    "platformJobKvsetExt": (2, 31, r"[a-z](?!.*--)[a-z0-9-]*[a-z0-9]"),
    "platformJobKvsetHyb": (2, 31, r"[a-z](?!.*--)[a-z0-9-]*[a-z0-9]"),
    "caeExtCell": (2, 32, r"[a-z][a-z0-9-]*[a-z0-9]"),
    "caeHybCell": (2, 32, r"[a-z][a-z0-9-]*[a-z0-9]"),
    "snetCaeHybCell": (1, 80, r"[a-zA-Z0-9][\w.-]*[\w]"),
    "nsgCaeHybCell": (1, 80, r"[a-zA-Z0-9][\w.-]*[\w]"),
    "platformJobKvsetExtCell": (2, 31, r"[a-z](?!.*--)[a-z0-9-]*[a-z0-9]"),
    "platformJobDbinitHybCell": (2, 31, r"[a-z](?!.*--)[a-z0-9-]*[a-z0-9]"),
    "runtimeIdentity": (3, 128, r"[a-zA-Z0-9][\w-]*"),
    "deliveryIdentity": (3, 128, r"[a-zA-Z0-9][\w-]*"),
    "easyAuthIdentity": (3, 128, r"[a-zA-Z0-9][\w-]*"),
    "deliveryFederatedCredential": (3, 120, r"[a-zA-Z0-9][\w-]{2,119}"),
    "postgresServer": (3, 63, r"[a-z0-9]+(-[a-z0-9]+)*"),
    "portalPostgresServer": (3, 63, r"[a-z0-9]+(-[a-z0-9]+)*"),
    "pepPortalPostgres": (2, 64, r"[a-zA-Z0-9][\w.-]*[\w]"),
    "sqlServer": (1, 63, r"[a-z0-9]([a-z0-9-]*[a-z0-9])?"),
    "portalSqlServer": (1, 63, r"[a-z0-9]([a-z0-9-]*[a-z0-9])?"),
    "pepPortalSql": (2, 64, r"[a-zA-Z0-9][\w.-]*[\w]"),
    "pepPostgres": (2, 64, r"[a-zA-Z0-9][\w.-]*[\w]"),
    "pepSql": (2, 64, r"[a-zA-Z0-9][\w.-]*[\w]"),
    "pepVaultPortal": (2, 64, r"[a-zA-Z0-9][\w.-]*[\w]"),
    "pepStorageBlob": (2, 64, r"[a-zA-Z0-9][\w.-]*[\w]"),
    "envVaultPrivatePepHyb": (2, 64, r"[a-zA-Z0-9][\w.-]*[\w]"),
    "pepStorageBlobNic": (1, 80, r"[a-zA-Z0-9][\w.-]*[\w]"),
    "budget": (1, 63, r"[\w-]+"),
    "frontDoorPortalOriginGroup": (1, 90, r"[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9]"),
    "frontDoorPortalOrigin": (1, 90, r"[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9]"),
    "frontDoorPortalRoute": (1, 90, r"[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9]"),
    "frontDoorDemoOriginGroup": (1, 90, r"[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9]"),
    "frontDoorDemoOrigin": (1, 90, r"[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9]"),
    "frontDoorDemoRoute": (1, 90, r"[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9]"),
    # A DNS name has at most 253 characters; the record set names are relative to the zone.
    "frontDoorValidationRecord": (1, 253, r"_dnsauth(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+"),
    "dnsHostRecord": (1, 253, r"[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*"),
    "dnsValidationRecord": (1, 253, r"_dnsauth(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+"),
    "frontDoorDeployment": (1, 64, r"[-\w.()]+"),
    "provisioningDeployment": (1, 64, r"[-\w.()]+"),
    "releaseDeployment": (1, 64, r"[-\w.()]+"),
    "entraDeployment": (1, 64, r"[-\w.()]+"),
    "portalEndpointDeployment": (1, 64, r"[-\w.()]+"),
    "portalDeployment": (1, 64, r"[-\w.()]+"),
    "demoDeployment": (1, 64, r"[-\w.()]+"),
    "easyAuthSecret": (1, 127, r"[0-9a-zA-Z-]+"),
    "demoEasyAuthSecret": (1, 127, r"[0-9a-zA-Z-]+"),
    # ADR-0084: the environment's own names (the environment* functions)
    "environmentResourceGroup": (1, 90, r"[-\w.()]*[-\w()]"),
    "environmentIdentitiesResourceGroup": (1, 90, r"[-\w.()]*[-\w()]"),
    "dnsZoneResourceGroup": (1, 90, r"[-\w.()]*[-\w()]"),
    "environmentProvisioningIdentity": (3, 128, r"[a-zA-Z0-9][\w-]*"),
    "environmentJobIdentityRecov": (3, 128, r"[a-zA-Z0-9][\w-]*"),
    "environmentJobIdentityDbinit": (3, 128, r"[a-zA-Z0-9][\w-]*"),
    "environmentJobIdentityKvset": (3, 128, r"[a-zA-Z0-9][\w-]*"),
    "environmentLogAnalyticsWorkspace": (4, 63, r"[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9]"),
    "environmentDiagnosticSetting": (1, 260, r"[\w.()-]+"),
    "environmentActionGroup": (1, 260, r"[\w.()-]+"),
    "environmentActionGroupShortName": (1, 12, r".+"),
    "environmentContainerRegistry": (5, 50, r"[a-zA-Z0-9]+"),
    "environmentBackupVault": (2, 50, r"[a-zA-Z][a-zA-Z0-9-]*"),
    "environmentFrontDoorProfile": (1, 260, r"[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9]"),
    "environmentFrontDoorEndpoint": (1, 46, r"[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9]"),
    "environmentFrontDoorWafPolicy": (1, 128, r"[a-zA-Z][a-zA-Z0-9]*"),
    "environmentFrontDoorSecurityPolicy": (1, 260, r"[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9]"),
    "environmentDeployment": (1, 64, r"[-\w.()]+"),
    "bootstrapDeployment": (1, 64, r"[-\w.()]+"),
    "entraAuditDeployment": (1, 64, r"[-\w.()]+"),
    "hostPortalEntraDeployment": (1, 64, r"[-\w.()]+"),
    "hostDemoEntraDeployment": (1, 64, r"[-\w.()]+"),
    "environmentGithubAppKeysVault": (3, 24, r"[a-z][a-z0-9]*"),
    # GitHub environments: 255 characters; federated credentials: 3-120 of [a-zA-Z0-9-_], alphanumeric first.
    "githubPlatformEnvironment": (1, 255, r"[a-z0-9][a-z0-9-]*"),
    "githubPlatformPlanEnvironment": (1, 255, r"[a-z0-9][a-z0-9-]*"),
    "githubPlatformCredential": (3, 120, r"[a-zA-Z0-9][\w-]*"),
    "githubPlatformPlanCredential": (3, 120, r"[a-zA-Z0-9][\w-]*"),
}


def to_regex(template: str, hashes: dict[str, str]) -> re.Pattern[str]:
    pattern = re.escape(template)
    for key, length in (("h6next", 6), ("h6p", 6), ("h6d", 6), ("h6g", 6), ("h6", 6), ("h5", 5)):
        token = re.escape("{" + key + "}")
        if key in hashes:
            pattern = pattern.replace(token, re.escape(hashes[key]))
        else:
            pattern = pattern.replace(token, f"(?P<{key}>{HASH}{{{length}}})", 1).replace(
                token, f"(?P={key})")
    return re.compile(pattern + r"\Z")


def case_naming(inp: dict) -> tuple[str, str, str]:
    """(convention, role, effective token) of a case's environment: no `azureNames` is a legacy environment that hosts apps."""
    names = inp.get("azureNames")
    if names is None:
        return "legacy", "apps", inp["env"]
    return names["convention"], names["role"], names["token"]


def case_names(case: dict) -> dict[str, str]:
    return {**case["platform"], **case["app"]}


def case_expected(inp: dict) -> dict[str, str]:
    convention, role, token = case_naming(inp)
    return expected(inp["prefix"], inp["env"], inp["slug"], inp["jobKey"], inp["host"], inp.get("incarnation", 0),
                    convention, role, token)


def case_label(inp: dict) -> str:
    convention, role, token = case_naming(inp)
    return f"[{inp['prefix']}/{inp['env']}/{convention}-{role}-{token}/{inp['slug']}]"


def check_case(case: dict) -> None:
    inp = case["input"]
    convention, role, token = case_naming(inp)
    legacy, apps = convention == "legacy", role == "apps"
    names = case_names(case)
    label = case_label(inp)
    exp = case_expected(inp)
    # Which names a case has follows its environment: the platform environment (no modes) has no mode, demo, app or
    # Entra records group name, a role-convention one has no older twin (ADR-0084).
    separate = set(CUSTOM_ROLE_KEYS) | (set(SEPARATE_APPS_KEYS) if apps else set())
    check(set(names) == set(exp) | separate,
          f"{label} the case's names differ from its environment's: only in the output {sorted(set(names) - set(exp) - separate)}, "
          f"only expected {sorted(set(exp) - set(names))}")

    h6 = names.get("hash6")
    if apps:
        check(re.fullmatch(f"{HASH}{{6}}", h6) is not None, f"{label} h6 '{h6}' isn't 6 x [a-z0-9]")
    for key, template in exp.items():
        actual = names.get(key)
        if actual is None:
            continue
        hashes = {"h6": h6} if "{h6}" in template and h6 else {}
        rx = to_regex(template, hashes)
        check(rx.match(actual) is not None, f"{label} {key}: expected '{template}', got '{actual}'")

    for key, (lo, hi, charset) in RULES.items():
        if key not in names:
            continue
        value = names[key]
        check(lo <= len(value) <= hi, f"{label} {key} '{value}' has {len(value)} characters, allowed {lo}-{hi}")
        check(re.fullmatch(charset, value) is not None, f"{label} {key} '{value}' violates {charset}")

    # The legacy convention returns every name as before ADR-0084 (section 2): the older functions are deleted, their names
    # held by the legacy cases' patterns and the frozen vectors.

    # Environment vaults: variant letter, distinct names, 24-character limit, generation bump.
    check(names["envVaultPublic"] != names["envVaultPrivate"], f"{label} public and private vault share a name")
    check(names["envVaultPrivate"] != names["envVaultPrivateNextGeneration"],
          f"{label} vaultGeneration bump doesn't change the private vault name")
    for key in ("envVaultPublic", "envVaultPrivate"):
        check(len(names[key]) <= 24, f"{label} {key} '{names[key]}' exceeds 24")
    # The environment vaults keep their form in the role convention (R4): their hash is seeded with the group's name.
    check(names["envVaultPublic"].startswith(f"kv{inp['prefix']}{token}p"), f"{label} envVaultPublic '{names['envVaultPublic']}' lost its R4 form")
    # Portal (ADR-0036, ADR-0025): its own RG, CAE and network, never equal to a network mode's
    # names or the platform RG of the same environment.
    portal_keys = ("portalResourceGroup", "caePortal", "vnetPortal", "snetCaePortal", "snetPepPortal", "nsgCaePortal",
                   "nsgPepPortal", "natGatewayPortal", "natPublicIpPortal01")
    other_keys = [k for k in ("environmentResourceGroup", "privateDnsResourceGroupExt", "privateDnsResourceGroupHyb", "caeExt",
                              "caeHyb", "caeInt", "vnetExt", "vnetHyb", "snetCaeExt", "snetPepHyb", "nsgCaeHyb", "nsgPepExt",
                              "natGatewayExt", "natPublicIp01", "environmentIdentitiesResourceGroup", "appResourceGroup")
                  if k in names]
    clashes = {k for k in portal_keys if names[k] in {names[o] for o in other_keys}}
    check(not clashes, f"{label} portal names equal other names: {sorted(clashes)}")
    # Resource groups, deployment records and Front Door objects of one environment are all different (the group's
    # name is the same in no two roles: R2 keeps rg-{prefix}-{role}-{token} apart from rg-{prefix}-dns, -entra, ...).
    rg_keys = [k for k in ("environmentResourceGroup", "environmentIdentitiesResourceGroup", "entraResourceGroup", "dnsZoneResourceGroup",
                           "privateDnsResourceGroupExt", "privateDnsResourceGroupHyb", "portalResourceGroup", "demoResourceGroup",
                           "entraEnvironmentResourceGroup", "appResourceGroup") if k in names]
    check(len({names[k] for k in rg_keys}) == len(rg_keys), f"{label} two resource group names are equal: {[names[k] for k in rg_keys]}")
    deployment_keys = [k for k in ("environmentDeployment", "bootstrapDeployment", "portalDeployment", "demoDeployment",
                                   "provisioningDeployment", "releaseDeployment", "frontDoorDeployment", "entraDeployment",
                                   "portalEndpointDeployment", "hostPortalEntraDeployment", "hostDemoEntraDeployment",
                                   "entraAuditDeployment") if k in names]
    check(len({names[k] for k in deployment_keys}) == len(deployment_keys),
          f"{label} two deployment names are equal: {[(k, names[k]) for k in deployment_keys]}")
    fd_keys = ("environmentFrontDoorProfile", "environmentFrontDoorEndpoint", "environmentFrontDoorSecurityPolicy",
               "environmentFrontDoorWafPolicy", "frontDoorPortalOriginGroup", "frontDoorPortalOrigin", "frontDoorPortalRoute")
    check(len({names[k] for k in fd_keys}) == len(fd_keys), f"{label} two Front Door names are equal")
    check(names["portalContainerApp"] != names.get("containerApp"), f"{label} portal Container App equals the app's")
    check(names["portalPostgresServer"] != names.get("postgresServer") and not names["portalPostgresServer"].endswith(h6 or "-"),
          f"{label} portal PostgreSQL server '{names['portalPostgresServer']}' equals or shares the hash of the app's")
    check(names["portalSqlServer"] != names.get("sqlServer") and not names["portalSqlServer"].endswith(h6 or "-"),
          f"{label} portal Azure SQL server '{names['portalSqlServer']}' equals or shares the hash of the app's")
    # The instance's registrations (section 9): the host's, never an app's or each other's.
    registrations = [names[k] for k in ("hostPortalEntraApplicationUniqueName", "hostPortalCliEntraApplicationUniqueName",
                                        "hostDemoEntraApplicationUniqueName")]
    check(len(set(registrations)) == 3 and registrations[1].endswith("--cli") and registrations[2].endswith("--demo")
          and not any(re.search(r"--i[0-9]+$", r) for r in registrations),
          f"{label} the portal, CLI and demo registrations {registrations} are not three names with --cli and --demo")
    if not legacy:
        check(registrations[0] == f"{inp['prefix']}-portal" and registrations[0].count("-") == 1,
              f"{label} a role-convention host's portal registration '{registrations[0]}' must have two segments, an app's has three or more")
    # Section 7: the platform environment's names in shared scopes drop the doubled word, an app environment's keep it.
    check(("platform-plan" == names["githubPlatformPlanEnvironment"]) == (role == "platform"),
          f"{label} githubPlatformPlanEnvironment '{names['githubPlatformPlanEnvironment']}' for role {role}")

    # Custom role definition GUIDs: GUID shape, one per role.
    roles = [names[k] for k in CUSTOM_ROLE_KEYS]
    for key, value in zip(CUSTOM_ROLE_KEYS, roles):
        check(GUID.fullmatch(value) is not None, f"{label} {key} '{value}' isn't a GUID")
    check(len(set(roles)) == len(roles), f"{label} custom role definition GUIDs are not distinct: {roles}")

    if not apps:
        return

    # Platform registry (ADR-0035): never an app registry name. For the same prefix and environment the legacy
    # registry is shorter than the app registry; the role convention joins the role, so `apps` and an app named apps
    # give one string up to the hash (check_join_pairs); its hash has its own seed in either convention.
    platform_registry, app_registry = names["environmentContainerRegistry"], names["containerRegistry"]
    check(platform_registry != app_registry and (not legacy or len(platform_registry) < len(app_registry)),
          f"{label} platform registry '{platform_registry}' must differ from (legacy: be shorter than) the app registry '{app_registry}'")
    check(not platform_registry.endswith(h6), f"{label} platform registry '{platform_registry}' reuses the app hash {h6}")
    check(names["appKeyVault"] != names["appKeyVaultNextGeneration"],
          f"{label} generation bump doesn't change the app vault name")
    # Capacity cells (ADR-0053): cell 01 keeps today's names (nothing existing is renamed); a later
    # cell's CAE, subnet, NSG and jobs differ from every existing name of the environment.
    for cell01, today in (("caeExtCell01", "caeExt"), ("snetCaeExtCell01", "snetCaeExt"), ("nsgCaeHybCell01", "nsgCaeHyb"),
                          ("platformJobKvsetExtCell01", "platformJobKvsetExt")):
        check(names[cell01] == names[today], f"{label} cell 01 renames {today}: '{names[today]}' -> '{names[cell01]}'")
    later = ("caeExtCell", "caeHybCell", "snetCaeHybCell", "nsgCaeHybCell", "platformJobKvsetExtCell", "platformJobDbinitHybCell")
    existing = {names[o] for o in (*other_keys, *portal_keys, "platformJobKvsetExt", "platformJobKvsetHyb", "platformJobDbinitExt")}
    clashes = {k for k in later if names[k] in existing}
    check(not clashes and len({names[k] for k in later}) == len(later), f"{label} later-cell names equal existing names: {sorted(clashes)}")
    # Entra records per environment (ADR-0063): rg-{prefix}-entra-{env} sits in the portal host
    # environment's subscription next to the instance's rg-{prefix}-entra and the host's own groups;
    # it never equals any of them (rg_keys above: all different).
    # The hosted portal demo (ADR-0079): its own resource group and CAE, never another's; its names in shared
    # scopes (the host's Front Door profile, rg-{prefix}-entra, the DNS zone's owner mark) never an app's or
    # the portal's: each holds --, which no slug or environment name has; its secret is the reserved slug's.
    check(names["caeDemo"] not in {names[k] for k in ("caeExt", "caeHyb", "caeInt", "caePortal")}
          and names["demoContainerApp"] not in {names["containerApp"], names["portalContainerApp"]},
          f"{label} the demo's CAE or Container App equals another name")
    for demo_key, others in (("frontDoorDemoOriginGroup", ("frontDoorOriginGroup", "frontDoorPortalOriginGroup")),
                             ("frontDoorDemoOrigin", ("frontDoorOrigin", "frontDoorPortalOrigin")),
                             ("frontDoorDemoRoute", ("frontDoorRoute", "frontDoorPortalRoute")),
                             ("hostDemoEntraApplicationUniqueName", ("entraApplicationUniqueName", "hostPortalEntraApplicationUniqueName",
                                                                    "hostPortalCliEntraApplicationUniqueName")),
                             ("hostDemoEntraDeployment", ("entraDeployment", "hostPortalEntraDeployment")),
                             ("demoDnsOwner", ("containerApp",))):
        check("--" in names[demo_key] and not re.search(r"--i[0-9]+$", names[demo_key])
              and names[demo_key] not in {names[o] for o in others},
              f"{label} {demo_key} '{names[demo_key]}' must hold -- (no slug does) and differ from {others}")
    check(names["demoEasyAuthSecret"] == "easyauth-portal" and names["demoEasyAuthSecret"] != names["easyAuthSecret"],
          f"{label} the demo's Easy Auth secret '{names['demoEasyAuthSecret']}' must be the reserved slug's easyauth-portal")
    # The portal's Front Door objects (ADR-0071) share the profile with the apps' and never take an app's name.
    for portal_key, app_key in (("frontDoorPortalOriginGroup", "frontDoorOriginGroup"), ("frontDoorPortalOrigin", "frontDoorOrigin"),
                                ("frontDoorPortalRoute", "frontDoorRoute")):
        check(names[portal_key] != names[app_key], f"{label} {portal_key} '{names[portal_key]}' equals the app's {app_key}")
    # Front Door (ADR-0010, amended 2026-11-01): the record names put the host back together within
    # its zone.
    check(f"{names['dnsHostRecord']}.contoso.com" == inp["host"]
          and names["dnsValidationRecord"] == f"_dnsauth.{names['dnsHostRecord']}",
          f"{label} DNS record names {names['dnsHostRecord']} / {names['dnsValidationRecord']} don't match host {inp['host']}")
    # Portal-side vault endpoint (ADR-0025): its deployment in the portal RG never equals the portal's
    # own deployment or an app deployment name (deployment_keys above: all different).
    check(names["hostPortalEntraApplicationUniqueName"] != names["entraApplicationUniqueName"]
          and names["hostPortalEntraDeployment"] != names["entraDeployment"],
          f"{label} portal registration uniqueName or deployment equals the app's")
    # Entra uniqueName per incarnation (ADR-0061): `--` only above incarnation 0, never in a first
    # incarnation's name (slug and environment names have no `--`), so the two can't be equal.
    unique_name, incarnation = names["entraApplicationUniqueName"], inp.get("incarnation", 0)
    check(("--" in unique_name) == (incarnation > 0) and unique_name.startswith(f"{inp['prefix']}-{inp['slug']}-{inp['env']}"),
          f"{label} entraApplicationUniqueName '{unique_name}' for incarnation {incarnation}")
    # Display name rule: env suffix outside prod (the logical name: it is the user-facing name).
    want_display = "Hotel Inventory" if inp["envKind"] == "prod" else f"Hotel Inventory ({inp['env']})"
    check(names["entraApplicationDisplayName"] == want_display,
          f"{label} entraApplicationDisplayName '{names['entraApplicationDisplayName']}' != '{want_display}'")
    # App groups (ADR-0077): {prefix}-{slug}-{kind}-{role} (role lower case, dots as underscores), --i{n} above
    # incarnation 0, at most 64 characters (a mail nickname); the display name from the name prefix, the title, the
    # kind and the role's display name (naming.tests.bicep: role Reader unless the case names one, prefix 'SAF - App').
    app_role = inp.get("role", "Reader").lower().replace(".", "_")
    want_group = f"{inp['prefix']}-{inp['slug']}-{inp['envKind']}-{app_role}" + (f"--i{incarnation}" if incarnation else "")
    check(names["appGroupUniqueName"] == want_group and len(want_group) <= 64
          and re.fullmatch(r"[a-z0-9_-]+", names["appGroupUniqueName"]) is not None,
          f"{label} appGroupUniqueName '{names['appGroupUniqueName']}' != '{want_group}'")
    want_group_display = f"SAF - App - Hotel Inventory - {'Prod' if inp['envKind'] == 'prod' else 'Non-prod'} - Reader"
    check(names["appGroupDisplayName"] == want_group_display,
          f"{label} appGroupDisplayName '{names['appGroupDisplayName']}' != '{want_group_display}'")


def check_custom_role_guids(cases: list[dict]) -> None:
    """Custom role GUIDs depend on tenant and prefix only: same prefix -> same GUID, other prefix -> other GUID."""
    for key in CUSTOM_ROLE_KEYS:
        by_prefix: dict[str, set[str]] = {}
        for case in cases:
            by_prefix.setdefault(case["input"]["prefix"], set()).add(case["platform"].get(key, ""))
        check(all(len(v) == 1 for v in by_prefix.values()), f"{key}: GUID differs within one prefix: {by_prefix}")
        values = [next(iter(v)) for v in by_prefix.values()]
        check(len(set(values)) == len(values), f"{key}: two prefixes share a GUID: {by_prefix}")


# The hosted demo's names that hold the environment (ADR-0079): the demo runs in demo.environment, any one, and an
# environment's pipeline removes only its own, so two environments of one instance never share one of them. The demo's
# registration names are not among them: they follow the portal host's convention (ADR-0084 section 9), and the role
# convention gives the instance one of each.
DEMO_ENV_KEYS = ("demoResourceGroup", "caeDemo", "demoContainerApp", "demoIdentity", "demoDeployment", "frontDoorDemoOriginGroup",
                 "frontDoorDemoOrigin", "frontDoorDemoRoute")


# ---------------------------------------------------------------------------------------------
# ADR-0084: the environment's naming input, which value each name follows, the refused words, the limits and the
# disjointness of the roles.
# ---------------------------------------------------------------------------------------------

# No older function of the environment* ones is left: ADR-0084 W3 deleted the most, W5 the last (platformResourceGroup, once
# infra/app/delivery/names.bicep took environmentResourceGroup).
SEPARATE_APPS_KEYS = ("entraApplicationDisplayName", "appGroupUniqueName", "appGroupDisplayName")

# Which value each function that takes an environment follows (ADR-0084 section 5), by class:
#   naming   the environment's naming input (`environmentNaming`): its own names and the portal host's registrations
#   token    the effective token as `env`: names that keep their form with it (R3: the portal's, the demo's, the network
#            modes' and an app's names; R4: the environment vaults)
#   logical  the logical name, in a scope the environments share (GitHub, Azure DevOps, federated credentials, Entra)
# A function that takes an environment and isn't listed fails (a new name must pick its value), and so does one that is
# listed and no longer exists or takes none.
CLASSIFICATION: dict[str, tuple[str, str]] = {
    **{f: ("naming", "") for f in (
        "environmentResourceGroup", "environmentIdentitiesResourceGroup", "environmentProvisioningIdentity",
        "environmentJobIdentity", "environmentLogAnalyticsWorkspace", "environmentDiagnosticSetting", "environmentActionGroup",
        "environmentActionGroupShortName", "environmentContainerRegistry", "environmentBackupVault", "environmentFrontDoorProfile",
        "environmentFrontDoorEndpoint", "environmentFrontDoorWafPolicy", "environmentFrontDoorSecurityPolicy",
        "environmentDeployment", "bootstrapDeployment", "environmentGithubAppKeysVault", "hostPortalEntraApplicationUniqueName",
        "hostPortalCliEntraApplicationUniqueName", "hostDemoEntraApplicationUniqueName", "hostPortalEntraDeployment",
        "hostDemoEntraDeployment")},
    **{f: ("token", "") for f in (
        "privateDnsResourceGroup", "managedEnvironment", "cellManagedEnvironment", "cellCaeSubnet", "cellCaeNetworkSecurityGroup",
        "portalManagedEnvironment", "portalResourceGroup", "portalPostgresServer", "portalSqlServer", "portalDeployment",
        "demoResourceGroup", "demoManagedEnvironment", "demoContainerApp", "demoIdentity", "demoDeployment",
        "virtualNetwork", "subnet", "networkSecurityGroup", "natGateway", "natGatewayPublicIp", "hubPeering",
        "environmentKeyVault", "frontDoorOriginGroup", "frontDoorOrigin", "frontDoorRoute", "frontDoorPortalOriginGroup",
        "frontDoorPortalOrigin", "frontDoorPortalRoute", "frontDoorDemoOriginGroup", "frontDoorDemoOrigin", "frontDoorDemoRoute",
        "appResourceGroup", "runtimeIdentity", "deliveryIdentity", "easyAuthIdentity", "containerRegistry", "appKeyVault",
        "storageAccount", "websiteStorageAccount", "websiteDraftStorageAccount", "postgresServer", "sqlServer",
        "applicationInsights", "actionGroup", "actionGroupShortName", "metricAlert", "budget", "provisioningDeployment",
        "frontDoorDeployment")},
    **{f: ("logical", "") for f in (
        "entraEnvironmentResourceGroup", "deliveryFederatedCredential", "entraDeployment", "portalEndpointDeployment",
        "entraApplicationUniqueName", "entraApplicationDisplayName", "adoServiceConnection", "adoEnvironment",
        "provisioningServiceConnection", "adoPlatformPipeline", "adoPlatformEnvironment", "githubAppEnvironment",
        "githubPlatformEnvironment", "githubPlatformPlanEnvironment", "githubPlatformCredential",
        "githubPlatformPlanCredential", "githubEntraEnvironment")},
}
ENVIRONMENT_PARAMS = ("env", "naming", "host", "demoEnv")
# Exported functions that no output of naming.tests.bicep calls, with the reason (the others fail: a name the module
# computes without a vector).
UNTESTED_FUNCTIONS = {
    "modeAbbreviation": "its three values are in every name that holds a mode (ext, hyb, int)",
    "vaultVariantLetter": "its two values are in every environment vault",
    "hash5EnvironmentVault": "the hash inside every environment vault name",
    "privateDnsZone": "Azure-dictated zone names, not computed from an input of the instance",
}


def exported_functions(text: str) -> dict[str, list[tuple[str, str]]]:
    """name -> [(parameter, type)] of every function marked @export() in naming.bicep."""
    out: dict[str, list[tuple[str, str]]] = {}
    pending = False
    for line in text.splitlines():
        stripped = line.strip()
        if stripped.startswith("type "):
            pending = False
            continue
        if stripped == "@export()":
            pending = True
            continue
        m = re.match(r"func (\w+)\((.*?)\) (\w+) =>", line)
        if m:
            if pending:
                out[m.group(1)] = [tuple(p.strip().split(" ", 1)) for p in m.group(2).split(",") if p.strip()]  # type: ignore[misc]
            pending = False
    return out


def check_classification(text: str, tests_text: str) -> None:
    """Every exported function that takes an environment has a class; every exported function is called by the tests."""
    funcs = exported_functions(text)
    takes = {n for n, params in funcs.items()
             if any(p[0] in ENVIRONMENT_PARAMS or (len(p) > 1 and p[1] == "environmentNaming") for p in params)}
    listed = set(CLASSIFICATION)
    check(takes == listed,
          f"classification: functions that take an environment and are not classified: {sorted(takes - listed)}; "
          f"classified but gone or taking none: {sorted(listed - takes)} (ADR-0084 section 5: each says whether its name "
          f"follows the naming input, the token or the logical name)")
    for name, (cls, twin) in CLASSIFICATION.items():
        params = funcs.get(name, [])
        has_naming = any(len(p) > 1 and p[1] == "environmentNaming" for p in params)
        check(has_naming == (cls == "naming"), f"classification: {name} is '{cls}' but {'takes' if has_naming else 'does not take'} an environmentNaming")
        if cls in ("token", "logical"):
            check(any(p[0] == "env" for p in params), f"classification: {name} is '{cls}' but takes no env")
    for name in funcs:
        if name in UNTESTED_FUNCTIONS:
            check(f"naming.{name}(" not in tests_text, f"{name} is listed untested but naming.tests.bicep calls it")
            continue
        check(f"naming.{name}(" in tests_text, f"naming.tests.bicep never calls the exported function {name}: add a vector or list it in UNTESTED_FUNCTIONS")
    check(set(UNTESTED_FUNCTIONS) <= set(funcs), "UNTESTED_FUNCTIONS lists a function that no longer exists")


# ---- refused words (ADR-0084 section 4) ------------------------------------------------------------------------------

REFUSED_EXCEPTIONS = ("saf", "prod", "nonprod")
PREFIX_SLOTS = ("p(prefix)",)
ENV_SLOTS = ("e(env)", "e(demoEnv)", "envSegment(naming)", "envJoined(naming)", "envToken(naming)", "envToken(host)")


def split_pieces(literal: str) -> list[tuple[str, str]]:
    """A Bicep string literal body as [("text", ...), ("slot", expression)], with nested quotes and braces in a slot."""
    pieces: list[tuple[str, str]] = []
    text, i = "", 0
    while i < len(literal):
        if literal.startswith("${", i):
            if text:
                pieces.append(("text", text))
                text = ""
            depth, j, quoted = 1, i + 2, False
            while j < len(literal) and depth:
                ch = literal[j]
                if quoted:
                    if ch == "\\":
                        j += 1
                    elif ch == "'":
                        quoted = False
                elif ch == "'":
                    quoted = True
                elif ch == "{":
                    depth += 1
                elif ch == "}":
                    depth -= 1
                j += 1
            pieces.append(("slot", literal[i + 2:j - 1].strip()))
            i = j
        elif literal[i] == "\\":
            text += literal[i + 1:i + 2]
            i += 2
        else:
            text += literal[i]
            i += 1
    if text:
        pieces.append(("text", text))
    return pieces


def function_bodies(text: str) -> dict[str, str]:
    """name -> the text of a function (its signature to the next blank line), exported or not."""
    bodies: dict[str, str] = {}
    lines = text.splitlines()
    i = 0
    while i < len(lines):
        m = re.match(r"func (\w+)\(", lines[i])
        if m:
            j = i
            while j < len(lines) and lines[j].strip():
                j += 1
            bodies[m.group(1)] = "\n".join(lines[i:j])
            i = j
        else:
            i += 1
    return bodies


def literals_of(body: str) -> list[str]:
    """The string literals of a function body (not of an @description or a comment), nested quotes in ${...} kept."""
    out: list[str] = []
    i = 0
    while i < len(body):
        if body.startswith("//", i):
            while i < len(body) and body[i] != "\n":
                i += 1
        elif body[i] == "'":
            j, depth, quoted = i + 1, 0, False
            while j < len(body):
                ch = body[j]
                if ch == "\\":
                    j += 2
                    continue
                if depth:
                    if quoted:
                        if ch == "'":
                            quoted = False
                    elif ch == "'":
                        quoted = True
                    elif ch == "{":
                        depth += 1
                    elif ch == "}":
                        depth -= 1
                elif ch == "$" and body.startswith("${", j):
                    depth, j = 1, j + 1
                elif ch == "'":
                    break
                j += 1
            out.append(body[i + 1:j])
            i = j + 1
        else:
            i += 1
    return out


def enumerated(text: str, bodies: dict[str, str]) -> dict[str, tuple[set[str], set[str]]]:
    """Slot expression -> (values next to a slot on its left, on its right): the edge segments of the values it can take.

    Taken from naming.bicep itself: a function's own list (`contains(['cae', 'pep'], purpose)`), the mode abbreviations,
    the platform job steps (from platformJob's description), the role words, the capacity cell suffixes.
    """
    def edges(values: set[str]) -> tuple[set[str], set[str]]:
        return {v.split("-")[-1] for v in values}, {v.split("-")[0] for v in values}

    out: dict[str, tuple[set[str], set[str]]] = {}
    modes = set(re.findall(r"\? '([a-z]+)'", bodies["modeAbbreviation"]))
    out["modeAbbreviation(mode)"] = edges(modes)
    out["networkSegment(mode)"] = edges(modes | {"portal"})
    steps = re.search(r"step = ([a-z| ]+?) \(", text)
    check(steps is not None, "refused words: the platform job steps are not in platformJob's description")
    if steps:
        step_values = {s.strip() for s in steps.group(1).split("|")}
        out["j(step)"] = out["j(jobKey)"] = edges(step_values)
    out["githubAppRole(role)"] = edges(set(re.findall(r"'([a-z]+)'", re.search(r"contains\(\[([^\]]*)\], role\)", bodies["githubAppRole"]).group(1))))  # type: ignore[union-attr]
    roles = set(re.findall(r"'([a-z]+)'", re.search(r"contains\(\[([^\]]*)\], naming\.role\)", bodies["envRole"]).group(1)))  # type: ignore[union-attr]
    # The role words come first in an envSegment/envJoined slot's content: they touch what is on its left, never what is on its right.
    for expr in ("envSegment(naming)", "envJoined(naming)"):
        out[expr] = (set(), roles)
    out["cellSuffix(cell)"] = edges({f"c{n:02d}" for n in range(1, 100)})
    return out


def derive_refused_words(text: str) -> tuple[set[str], dict[str, set[str]]]:
    """The words an environment name, a token and the prefix must not be (ADR-0084 section 4), from naming.bicep's patterns.

    A word is a segment of eight characters or fewer that sits next to {prefix}, {env} or {token} in a name pattern, across
    a hyphen or joined without one: the fixed words of the patterns and the values that fill a slot next to them (job
    steps, mode abbreviations, purposes, cell suffixes, role words). Not the literals that are no such segment (hash seeds,
    names without those inputs, the kinds). A word of one character can't be an environment name.
    """
    bodies = function_bodies(text)
    enum_global = enumerated(text, bodies)
    words: dict[str, set[str]] = {}

    def add(word: str, source: str) -> None:
        if re.fullmatch(r"[a-z][a-z0-9]{1,7}", word):
            words.setdefault(word, set()).add(source)

    for name, body in bodies.items():
        local: dict[str, tuple[set[str], set[str]]] = dict(enum_global)
        for m in re.finditer(r"contains\(\[([^\]]*)\], (\w+)\)", body):
            values = set(re.findall(r"'([^']+)'", m.group(1)))
            local[m.group(2)] = ({v.split("-")[-1] for v in values}, {v.split("-")[0] for v in values})
        for literal in literals_of(body):
            if literal.startswith("naming:") or re.match(r"[\w.-]+\.bicep:", literal):
                continue
            pieces = split_pieces(literal)
            for i, (kind_, value) in enumerate(pieces):
                if kind_ != "slot" or not (value in PREFIX_SLOTS or value in ENV_SLOTS or value.startswith("take(p(prefix)")
                                           or value.startswith("take(e(env)") or value.startswith("take(envToken(")):
                    continue
                for step in (-1, 1):
                    j = i + step
                    while 0 <= j < len(pieces):
                        k, v = pieces[j]
                        if k == "text":
                            stripped = v.strip("-")
                            if not stripped:
                                j += step
                                continue
                            part = (v.rstrip("-") if step < 0 else v.lstrip("-"))
                            segment = part.split("-")[-1] if step < 0 else part.split("-")[0]
                            if segment:
                                add(segment, name)
                        else:
                            left, right = local.get(v, (set(), set()))
                            for w in (left if step < 0 else right):
                                add(w, name)
                        break
    return set(words), words


def check_refused_words(text: str) -> set[str]:
    refused, sources = derive_refused_words(text)
    wrong = refused & set(REFUSED_EXCEPTIONS)
    check(not wrong, f"refused words: the derivation returns {sorted(wrong)}, which are never refused (ADR-0084 section 4): "
                     f"from {[(w, sorted(sources[w])) for w in sorted(wrong)]}")
    for word in ("platform", "apps", "portal", "demo", "entra", "plan", "core", "github", "cli", "run", "deploy", "auth", "dns",
                 "app", "rg", "id", "kv", "cr", "afd", "fde", "log", "snet", "ext", "hyb", "int", "dbinit", "kvset", "recov",
                 "c01", "c99", "ado"):
        check(word in refused, f"refused words: '{word}' is in ADR-0084 section 4's list but not derived")
    refused -= set(REFUSED_EXCEPTIONS)
    # The copies: the schema's `refusedWord`, the CLI's and the portal's (sorted lists, equal to the derivation).
    schema = json.loads((REPO / "config" / "schema" / "instance.schema.json").read_text())
    in_schema = schema.get("$defs", {}).get("refusedWords", {}).get("enum", [])
    check(sorted(in_schema) == sorted(refused),
          f"refused words: config/schema/instance.schema.json $defs.refusedWords differs from the derivation: "
          f"missing {sorted(refused - set(in_schema))}, extra {sorted(set(in_schema) - refused)} "
          f"(regenerate with check-naming.py --print-refused)")
    for rel in ("tools/platform-cli/src/naming-guards.ts", "portal/shared/src/naming.ts"):
        source = (REPO / rel).read_text()
        m = re.search(r"export const REFUSED_NAME_WORDS: readonly string\[\] = \[(.*?)\];", source, re.S)
        if not m:
            failures.append(f"refused words: {rel} has no `export const REFUSED_NAME_WORDS: readonly string[] = [...]`")
            continue
        copy = set(re.findall(r'"([a-z0-9]+)"', m.group(1)))
        check(copy == refused, f"refused words: {rel} differs from the derivation: missing {sorted(refused - copy)}, extra {sorted(copy - refused)}")
    return refused


# ---- the disjointness of the roles (ADR-0084 sections 3, 5 and 16) ---------------------------------------------------

# Names that carry no environment (instance-wide, or an app's own): equal between two environments of one instance by
# design. A name outside this set that two environments share is a collision.
ENV_INDEPENDENT_KEYS = frozenset((
    "portalContainerApp", "portalPostgresDatabase", "portalSqlDatabase", "platformJobDbinitExt", "platformJobKvsetExt",
    "platformJobKvsetHyb", "platformJobKvsetExtCell01", "platformJobKvsetExtCell", "platformJobDbinitHybCell",
    "entraProvisioningIdentity", "adoAutomationIdentity", "githubAutomationIdentity", "portalIdentity", "githubAppKeySignerRoleName",
    "platformDeploymentOperatorRoleName", "githubPlatformConfigRepository", "githubCoreRepository", "githubPlatformTeam",
    "githubWorkflowsRuleset", "githubPlatformConfigRuleset", "githubPlatformConfigReviewRuleset", "githubCoreTagsRuleset",
    "githubCoreTagCreationRuleset", "githubCallerFile", "githubInstanceProperty", "githubAppAutomation", "githubAppPortal",
    "githubAppAutomationLongOrganization", "githubAppPortalLongOrganization", "githubAppKeyAutomation", "githubAppKeyPortal",
    "githubPlatformWorkflow", "identitiesLock", "entraResourceGroup", "entraAuditAlertTier0", "entraAuditAlertConsent",
    "instanceServiceConnection", "entraServiceConnection", "entraAuditDeployment", "dnsZoneResourceGroup", "demoEasyAuthSecret",
    "demoDnsOwner", "appDeployerRoleName", "appEnvironmentJoinerRoleName", "entraDeploymentOperatorRoleName",
    "platformJobSecretWriterRoleName", *CUSTOM_ROLE_KEYS,
    # an app's names without an environment, and the names that only the app's host, kind or title decide
    "slugCompact", "websiteReleaseContainer", "containerApp", "containerAppJob", "registryRepository", "easyAuthSecret",
    "sqlDatabase", "postgresDatabase", "adoDeliveryPipeline", "releaseDeployment", "githubRepository", "githubAppTeam",
    "frontDoorCustomDomain", "frontDoorValidationRecord", "dnsHostRecord", "dnsValidationRecord", "appGroupUniqueName",
    "appGroupDisplayName", "entraApplicationDisplayName",
))
# One per instance: the portal's names (and the host's registrations, and the App keys vault) exist in the portal host
# only, so a pair compares them for the host and leaves the other environment's out.
PORTAL_HOST_KEYS = frozenset((
    "caePortal", "portalResourceGroup", "portalPostgresServer", "pepPortalPostgres", "portalSqlServer", "pepPortalSql",
    "vnetPortal", "snetCaePortal", "snetPepPortal", "nsgCaePortal", "nsgPepPortal", "natGatewayPortal", "natPublicIpPortal01",
    "dnsZoneLinkPortal", "frontDoorPortalOriginGroup", "frontDoorPortalOrigin", "frontDoorPortalRoute", "portalDeployment",
    "hostPortalEntraApplicationUniqueName", "hostPortalCliEntraApplicationUniqueName", "hostDemoEntraApplicationUniqueName",
    "hostPortalEntraDeployment", "hostDemoEntraDeployment", "environmentGithubAppKeysVault",
))


def environment_pair_cases(vectors: dict) -> list[dict]:
    out = []
    for pair in vectors["confusable"]["environmentPairs"]:
        out += [{**vectors["base"], **pair["a"]}, {**vectors["base"], **pair["b"]}]
    return out


def join_pair_cases(vectors: dict) -> list[dict]:
    out = []
    for pair in vectors["confusable"]["joinPairs"]:
        out += [{**vectors["base"], **pair["a"]}, {**vectors["base"], **pair["b"]}]
    return out


def pair_names(case: dict, is_host: bool) -> dict[str, str]:
    """The names a pair compares: the portal's only for the host."""
    names = case_names(case)
    if not is_host:
        for key in PORTAL_HOST_KEYS:
            names.pop(key, None)
    return names


def check_environment_pairs(vectors: dict, cases: list[dict]) -> list[str]:
    """Two environments of one instance share no name except the listed (ADR-0084 sections 3, 5 and 16): the platform
    environment and an app environment with one token; two app environments of one subscription; a legacy environment and a
    role-convention one (`appsprod` and `prod`). Returns the names that are apart only through a hash: names whose pattern
    holds a hash part ({h5}, {h6}, ...) and that are the same string up to it, never a name that merely differs at its end."""
    conf = vectors["confusable"]
    known = conf["knownEnvironmentCollisions"]
    pairs = conf["environmentPairs"]
    check(len(cases) == 2 * len(pairs), f"environment pairs: {len(cases)} snapshot cases for {len(pairs)} pairs")
    equal_somewhere: set[str] = set()
    hashed: set[str] = set()
    used: set[str] = set()
    for i, pair in enumerate(pairs):
        if 2 * i + 1 >= len(cases):
            break
        label = f"[environment pair '{pair['label']}']"
        ca, cb = cases[2 * i], cases[2 * i + 1]
        a = pair_names(ca, pair.get("portalHost") == "a")
        b = pair_names(cb, pair.get("portalHost") == "b")
        by_value: dict[str, list[str]] = {}
        for k, v in b.items():
            by_value.setdefault(v, []).append(k)
        collide: set[str] = set()
        for ka, va in a.items():
            for kb in by_value.get(va, []):
                if ka in ENV_INDEPENDENT_KEYS and kb in ENV_INDEPENDENT_KEYS:
                    equal_somewhere.add(ka)
                    continue
                collide.add(ka if ka == kb else f"{ka}={kb}")
        want = set(pair["collisions"])
        check(collide == want, f"{label} names that collide: {sorted(collide)}, expected {sorted(want)} "
                               f"(a name that two environments of one instance share lets one write the other's resource, or "
                               f"the other's records; fix the name, or list it with its reason in knownEnvironmentCollisions)")
        check(want <= set(known), f"{label} collisions without a reason in knownEnvironmentCollisions: {sorted(want - set(known))}")
        used |= want
        hash_keys = {k for k, template in case_expected(ca["input"]).items() if "{h" in template}
        for ka, va in a.items():
            if ka in ENV_INDEPENDENT_KEYS or ka not in b or ka not in hash_keys:
                continue
            vb = b[ka]
            if va != vb and len(va) == len(vb) and va[:-5] == vb[:-5] and re.fullmatch(f"{HASH}{{5}}", va[-5:]):
                hashed.add(ka)
            elif va != vb and len(va) == len(vb) and va[:-6] == vb[:-6] and re.fullmatch(f"{HASH}{{6}}", va[-6:]) and ka not in hashed:
                hashed.add(ka)
    unused = set(known) - used
    check(not unused, f"environment pairs: knownEnvironmentCollisions lists names no pair shows colliding: {sorted(unused)}")
    stale = ENV_INDEPENDENT_KEYS - equal_somewhere - {k for k in ENV_INDEPENDENT_KEYS if not any(k in case_names(c) for c in cases)}
    check(not stale, f"environment pairs: ENV_INDEPENDENT_KEYS lists names that no pair shows equal (the list must stay true): {sorted(stale)}")
    return sorted(hashed)


def check_join_pairs(vectors: dict, cases: list[dict]) -> None:
    """Alphanumeric joins (ADR-0084 section 3): names that join their parts without a separator can't be kept apart by their form.
    Each pair's two names are the same string up to their hash, and the hashes (seeded with different resources) differ."""
    pairs = vectors["confusable"]["joinPairs"]
    check(len(cases) == 2 * len(pairs), f"join pairs: {len(cases)} snapshot cases for {len(pairs)} pairs")
    for i, pair in enumerate(pairs):
        if 2 * i + 1 >= len(cases):
            break
        label = f"[join pair '{pair['label']}']"
        na, nb = case_names(cases[2 * i]), case_names(cases[2 * i + 1])
        (ka, ha), (kb, hb) = (pair["compare"]["a"]["key"], pair["compare"]["a"]["hash"]), (pair["compare"]["b"]["key"], pair["compare"]["b"]["hash"])
        va, vb = na[ka], nb[kb]
        check(len(va) == len(vb), f"{label} {ka} '{va}' ({len(va)}) and {kb} '{vb}' ({len(vb)}) differ in length: the pair compares nothing (ADR-0084 section 3)")
        check(va[:-ha] == vb[:-hb], f"{label} {ka} '{va}' and {kb} '{vb}' are no longer the same string up to their hash: the pair tests nothing")
        check(va != vb, f"{label} {ka} and {kb} are the same name '{va}'")
        check(re.fullmatch(f"{HASH}{{{ha}}}", va[-ha:]) is not None and re.fullmatch(f"{HASH}{{{hb}}}", vb[-hb:]) is not None,
              f"{label} the hash parts of '{va}' / '{vb}' have the wrong shape")


def check_shared_names(cases: list[dict]) -> int:
    """The names in scopes the environments share (section 7) are injective across the environments of the vectors: the
    platform environment (`platform`) and the app environments, with their logical names. Names are compared inside one
    namespace (an Azure DevOps pipeline and an Azure DevOps environment are different objects, and so are a GitHub environment
    and a federated credential); returns how many were compared."""
    seen: dict[tuple[str, str], tuple[str, str]] = {}
    envs: set[str] = set()
    compared = 0
    for case in cases:
        inp = case["input"]
        env = inp["env"]
        if env in envs:
            continue
        envs.add(env)
        names = case_names(case)
        for key, namespace in SHARED_NAMESPACES.items():
            if key not in names:
                continue
            compared += 1
            value = names[key]
            if (namespace, value) in seen and seen[(namespace, value)] != (key, env):
                failures.append(f"shared names: {key} of '{env}' and {seen[(namespace, value)][0]} of '{seen[(namespace, value)][1]}' "
                                f"are both '{value}' in {namespace} (ADR-0084 section 7)")
            seen[(namespace, value)] = (key, env)
    check("platform" in envs, "the vectors have no platform environment: section 7's names are untested")
    return compared


# Where each shared-scope name lives: names in one namespace must differ across environments.
SHARED_NAMESPACES = {
    "githubAppEnvironment": "the environments of an app repository",
    "githubPlatformEnvironment": "the environments of the platform-config repository",
    "githubPlatformPlanEnvironment": "the environments of the platform-config repository",
    "githubEntraEnvironment": "the environments of the platform-config repository",
    "githubPlatformCredential": "the federated credentials of the platform identity",
    "githubPlatformPlanCredential": "the federated credentials of the platform identity",
    "adoPlatformPipeline": "the pipelines of \\platform",
    "adoPlatformEnvironment": "the environments of the platform project",
    "provisioningServiceConnection": "the service connections of the platform project",
    "entraEnvironmentResourceGroup": "the resource groups of the Entra subscription",
}
SHARED_KEYS = tuple(SHARED_NAMESPACES)


# ---- the limits (ADR-0084 section 3's tables) ---------------------------------------------------------------------------

# Worst-case length of a name, by the role of the maximum case that has it (prefix 8, token 8, slug 20 without a hyphen,
# job key 6; role `platform` is 8 characters, `apps` 4): the numbers of ADR-0084 section 3's tables. A name that
# is longer than its guard fails to evaluate; a name that differs from this table makes the ADR or the module wrong.
WORST_CASE_LENGTH: dict[str, dict[str, int]] = {
    "platform": {
        "environmentResourceGroup": 29, "environmentIdentitiesResourceGroup": 40, "environmentProvisioningIdentity": 42,
        "environmentJobIdentityDbinit": 36, "environmentLogAnalyticsWorkspace": 30, "environmentDiagnosticSetting": 31,
        "environmentActionGroup": 29, "environmentActionGroupShortName": 12, "environmentContainerRegistry": 32,
        "environmentBackupVault": 33, "environmentFrontDoorProfile": 30, "environmentFrontDoorSecurityPolicy": 31,
        "environmentFrontDoorEndpoint": 30, "environmentFrontDoorWafPolicy": 27, "bootstrapDeployment": 36,
        "environmentDeployment": 38, "environmentGithubAppKeysVault": 19, "envVaultPublic": 24, "envVaultPrivate": 24,
        "portalResourceGroup": 27, "caePortal": 28, "vnetPortal": 29, "snetCaePortal": 33, "snetPepPortal": 33,
        "nsgCaePortal": 32, "natGatewayPortal": 27, "natPublicIpPortal01": 34, "portalSqlServer": 35,
        "portalContainerApp": 18, "portalDeployment": 24, "pepPortalSql": 39, "dnsZoneLinkPortal": 34,
        "entraAuditDeployment": 20, "hostPortalEntraApplicationUniqueName": 15, "hostPortalCliEntraApplicationUniqueName": 20,
        "hostDemoEntraApplicationUniqueName": 21, "hostPortalEntraDeployment": 12, "hostDemoEntraDeployment": 18,
        "githubPlatformEnvironment": 8, "githubPlatformPlanEnvironment": 13, "githubPlatformCredential": 15,
        "githubPlatformPlanCredential": 20, "identitiesLock": 33, "frontDoorPortalRoute": 21,
    },
    "apps": {
        "demoResourceGroup": 25, "caeDemo": 26, "demoContainerApp": 25, "demoIdentity": 25, "demoDeployment": 22,
        "frontDoorDemoRoute": 27, "caeExtCell": 29, "privateDnsResourceGroupExt": 28, "vnetExt": 26, "natGatewayExt": 24,
        "snetCaeHybCell": 34, "nsgCaeHybCell": 33, "natPublicIp16": 31, "hubPeeringHyb": 33, "envVaultPrivatePepHyb": 32,
        "appResourceGroup": 45, "containerApp": 23, "containerAppJob": 31, "runtimeIdentity": 45, "deliveryIdentity": 48,
        "easyAuthIdentity": 46, "deliveryFederatedCredential": 37, "containerRegistry": 44, "appKeyVault": 24,
        "storageAccount": 24, "websiteStorageAccount": 24, "websiteDraftStorageAccount": 24, "postgresServer": 51,
        "sqlServer": 49, "pepPostgres": 55, "pepStorageBlob": 33, "pepStorageBlobNic": 37, "applicationInsights": 34,
        "actionGroup": 32, "metricAlertPgCredits": 45, "budget": 36, "actionGroupShortName": 12,
        "frontDoorOriginGroup": 32, "frontDoorOrigin": 34, "frontDoorRoute": 35, "provisioningDeployment": 32,
        "frontDoorDeployment": 32, "releaseDeployment": 28, "entraDeployment": 35, "portalEndpointDeployment": 40,
        "entraApplicationUniqueName": 38, "githubRepository": 29, "githubPlatformEnvironment": 17,
        "githubPlatformPlanEnvironment": 22, "githubEntraEnvironment": 23, "githubPlatformCredential": 24,
        "githubPlatformPlanCredential": 29,
    },
    "legacy": {
        "hostDemoEntraApplicationUniqueName": 30, "hostDemoEntraDeployment": 27, "hostPortalEntraApplicationUniqueName": 24,
    },
}
# The names that lose characters in the worst case (ADR-0084 section 3: "truncated"), and only those.
TRUNCATED_KEYS = frozenset(("environmentActionGroupShortName", "platformActionGroupShortName", "actionGroupShortName",
                            "appKeyVault", "storageAccount", "websiteStorageAccount", "websiteDraftStorageAccount", "pepVault",
                            "pepVaultPortal", "pepStorageBlob", "pepStorageBlobNic", "githubAppAutomationLongOrganization",
                            "githubAppPortalLongOrganization"))


def is_max_case(inp: dict) -> bool:
    return len(inp["prefix"]) == 8 and len(inp["env"]) == 8 and len(inp["slug"]) == 20 and len(inp["jobKey"]) == 6


def check_limits(cases: list[dict]) -> list[str]:
    """Worst-case vectors (ADR-0084 section 16): in each maximum case every name is within its limit (the guards in
    naming.bicep fail otherwise, and RULES holds Azure's), equals its pattern in full (check_case: only the TRUNCATED
    names lose characters) and, for the names of section 3's tables, has the length the ADR gives. Returns the tightest."""
    seen_roles: set[str] = set()
    tight: list[tuple[int, str]] = []
    for case in cases:
        inp = case["input"]
        if not is_max_case(inp):
            continue
        convention, role, token = case_naming(inp)
        if len(token) != 8:
            continue
        kind_ = "legacy" if convention == "legacy" else role
        seen_roles.add(kind_)
        names = case_names(case)
        for key, want in WORST_CASE_LENGTH.get(kind_, {}).items():
            if key not in names:
                failures.append(f"limits: the {kind_} maximum case has no name {key}")
                continue
            check(len(names[key]) == want, f"limits: {key} '{names[key]}' has {len(names[key])} characters in the {kind_} maximum case, "
                                         f"ADR-0084 section 3 says {want}")
        for key, (lo, hi, _) in RULES.items():
            if key in names and hi - len(names[key]) <= 1 and key not in TRUNCATED_KEYS:
                tight.append((hi - len(names[key]), f"{key} {len(names[key])}/{hi} ({kind_})"))
    check({"platform", "apps", "legacy"} <= seen_roles,
          f"limits: the vectors need a maximum case (prefix 8, environment 8, token 8, slug 20, job key 6) per role and for the legacy convention; have {sorted(seen_roles)}")
    return [t for _, t in sorted(tight)]


def check_demo_across_environments(cases: list[dict]) -> int:
    """The demo's environment names are injective across the environments of one prefix; returns the pairs checked."""
    seen: dict[tuple[str, str], dict[str, str]] = {}
    for case in cases:
        inp = case["input"]
        _, role, token = case_naming(inp)
        if role != "apps":
            continue  # the platform environment never runs the demo (ADR-0084 section 2)
        seen.setdefault((inp["prefix"], token), case_names(case))
    pairs = 0
    for (p1, e1), a in seen.items():
        for (p2, e2), b in seen.items():
            if p1 != p2 or e1 >= e2:
                continue
            pairs += 1
            same = [k for k in DEMO_ENV_KEYS if a.get(k) == b.get(k)]
            check(not same, f"[{p1}] the demo names {same} are the same in {e1} and {e2}: each environment's must differ (ADR-0079)")
    check(pairs > 0, "the naming vectors have no prefix with two environments: the demo names' injectivity across environments is unchecked")
    return pairs


def bicep_literal(value: object) -> str:
    """Render a Python value as a Bicep literal (single-quoted strings, unquoted keys)."""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, str):
        return "'" + value.replace("\\", "\\\\").replace("'", "\\'") + "'"
    if isinstance(value, list):
        return "[\n" + "\n".join(bicep_literal(v) for v in value) + "\n]"
    if isinstance(value, dict):
        return "{\n" + "\n".join(f"{k}: {bicep_literal(v)}" for k, v in value.items()) + "\n}"
    raise TypeError(type(value))


def param_text(cases: list[dict]) -> str:
    return "using 'naming.tests.bicep'\n\nparam cases = " + bicep_literal(cases) + "\n"


def load_vectors() -> dict:
    return json.loads(VECTORS.read_text())


def write_vectors(vectors: dict, cases: list[dict]) -> None:
    """--update-vectors: take the exact names from naming.bicep's own output (review the diff). A name a vector already
    has keeps its place, so a regenerated file differs by the names that changed and the names that are new."""
    for vector, case in zip(vectors["cases"], cases):
        fresh = case_names(case)
        vector["names"] = {**{k: fresh[k] for k in vector.get("names", {}) if k in fresh}, **fresh}
    VECTORS.write_text(json.dumps(vectors, indent=2, ensure_ascii=False) + "\n")
    print(f"updated {VECTORS.relative_to(REPO)} from the Bicep output")


def check_vectors(vectors: dict, cases: list[dict]) -> None:
    """Every name naming.bicep computes equals the shared vector, and the vector has no other name."""
    check(len(cases) == len(vectors["cases"]), f"{len(cases)} snapshot cases for {len(vectors['cases'])} vectors")
    for vector, case in zip(vectors["cases"], cases):
        inp = vector["input"]
        label = f"[vectors {case_label(inp)}]"
        actual = case_names(case)
        want = vector["names"]
        check(sorted(actual) == sorted(want),
              f"{label} name keys differ: only in Bicep {sorted(set(actual) - set(want))}, only in vectors {sorted(set(want) - set(actual))}")
        for key in sorted(set(actual) & set(want)):
            check(actual[key] == want[key], f"{label} {key}: naming.bicep gives '{actual[key]}', the vector says '{want[key]}'")


def confusable_cases(vectors: dict) -> list[dict]:
    """The inputs of the confusable pairs, a and b of each pair in turn."""
    out = []
    for pair in vectors["confusable"]["pairs"]:
        out += [{**vectors["base"], **pair["a"]}, {**vectors["base"], **pair["b"]}]
    return out


def check_confusable(vectors: dict, cases: list[dict]) -> list[str]:
    """Injectivity (ADR-0052): for each pair of confusable apps, exactly the listed names collide. Names
    that differ only through the app hash h6 are reported (they are apart because the hash of the app
    resource group name is), not failed. Returns the names that rely on the hash."""
    conf = vectors["confusable"]
    independent = set(conf["independent"])
    known = set(conf["knownNonInjective"])
    pairs = conf["pairs"]
    check(len(cases) == 2 * len(pairs), f"confusable: {len(cases)} snapshot cases for {len(pairs)} pairs")
    hashed: set[str] = set()
    for i, pair in enumerate(pairs):
        if 2 * i + 1 >= len(cases):
            break
        a, b = cases[2 * i]["app"], cases[2 * i + 1]["app"]
        label = f"[confusable '{pair['label']}']"
        check(a["appResourceGroup"] != b["appResourceGroup"], f"{label} both apps have the resource group {a['appResourceGroup']}")
        collide = {k for k in a if k not in independent and a[k] == b.get(k)}
        want = set(pair["collisions"])
        check(collide == want, f"{label} names that collide: {sorted(collide)}, expected {sorted(want)} "
                               f"(a new collision lets one app's deployment write another's resource; fix the name, or "
                               f"guard it and list it in knownNonInjective with the reason)")
        check(want <= known, f"{label} collisions without a reason in knownNonInjective: {sorted(want - known)}")
        ha, hb = a["hash6"], b["hash6"]
        check(ha != hb, f"{label} both apps have the hash {ha}")
        for k in a:
            if k not in independent | {"hash6"} and k not in collide and ha in a[k] and a[k].replace(ha, "{h6}") == b[k].replace(hb, "{h6}"):
                hashed.add(k)
    unused = known - {k for p in pairs for k in p["collisions"]}
    check(not unused, f"confusable: knownNonInjective lists names no pair shows colliding: {sorted(unused)}")
    return sorted(hashed)


def main() -> int:
    update = "--update-vectors" in sys.argv[1:]
    naming_text = NAMING.read_text()
    if "--print-refused" in sys.argv[1:]:
        refused, _ = derive_refused_words(naming_text)
        print(json.dumps(sorted(refused - set(REFUSED_EXCEPTIONS))))
        return 0
    vectors = load_vectors()
    with tempfile.TemporaryDirectory(prefix="saf-naming-") as tmp:
        work = Path(tmp)
        (work / "infra" / "modules" / "naming").mkdir(parents=True)
        (work / "infra" / "tests").mkdir(parents=True)
        shutil.copy(NAMING, work / "infra" / "modules" / "naming" / "naming.bicep")
        shutil.copy(TESTS, work / "infra" / "tests" / "naming.tests.bicep")
        shutil.copy(REPO / "bicepconfig.json", work / "bicepconfig.json")

        # 1. compile
        az_build(NAMING, work / "out")
        az_build(TESTS, work / "out")

        # 5. (started first) negative cases, in parallel threads, each in its own parameter file; checked below,
        #    in order, after the positive matrix and the confusable pairs.
        invalid = vectors["invalid"]
        pool = ThreadPoolExecutor(max_workers=WORKERS)
        negatives = [pool.submit(snapshot, work, param_text([{**vectors["base"], **entry["override"]}]), f"negative-{i}")
                     for i, entry in enumerate(invalid)]

        # 2./3./4. positive matrix: the inputs of the shared vectors
        rc, data, log = snapshot(work, param_text([c["input"] for c in vectors["cases"]]))
        if rc != 0 or data is None:
            failures.append(f"snapshot of the naming vectors failed:\n{log[:2000]}")
        else:
            cases = data["outputs"]["names"]
            if update:
                write_vectors(vectors, cases)
            check(any(is_max_case(c["input"]) for c in cases), "no maximum-length case in the matrix")
            for case in cases:
                check_case(case)
            check_custom_role_guids(cases)
            check_vectors(vectors, cases)
            print(f"positive cases: {len(cases)} evaluated ({len({case_naming(c['input'])[:2] for c in cases})} kinds of environment), "
                  f"every name compared with {VECTORS.name}")
            print(f"demo names across environments: {check_demo_across_environments(cases)} environment pair(s), all apart")
            print(f"shared-scope names (ADR-0084 section 7): {check_shared_names(cases)} compared across "
                  f"{len({c['input']['env'] for c in cases})} environments, all different")
            tight = check_limits(cases)
            print(f"limits: worst cases for the platform role, the apps role and the legacy convention; tightest: {', '.join(tight[:8])}")

        # 6. injectivity over confusable app pairs (ADR-0052), over the environment pairs and the alphanumeric joins
        #    (ADR-0084), in one snapshot
        app_cases, env_cases, join_cases = confusable_cases(vectors), environment_pair_cases(vectors), join_pair_cases(vectors)
        rc, data, log = snapshot(work, param_text(app_cases + env_cases + join_cases))
        if rc != 0 or data is None:
            failures.append(f"snapshot of the confusable pairs failed:\n{log[:2000]}")
        else:
            out = data["outputs"]["names"]
            hashed = check_confusable(vectors, out[:len(app_cases)])
            print(f"confusable pairs: {len(vectors['confusable']['pairs'])} evaluated; non-injective by design: "
                  f"{', '.join(sorted(vectors['confusable']['knownNonInjective']))}; apart only through h6: {', '.join(hashed)}")
            env_hashed = check_environment_pairs(vectors, out[len(app_cases):len(app_cases) + len(env_cases)])
            print(f"environment pairs: {len(vectors['confusable']['environmentPairs'])} evaluated; equal by design: "
                  f"{', '.join(sorted(vectors['confusable']['knownEnvironmentCollisions']))}; apart only through a hash: {', '.join(env_hashed)}")
            check_join_pairs(vectors, out[len(app_cases) + len(env_cases):])
            print(f"alphanumeric joins: {len(vectors['confusable']['joinPairs'])} evaluated, each the same string up to its hash")

        # 7. the classification of every function that takes an environment, and the refused words (ADR-0084)
        check_classification(naming_text, TESTS.read_text())
        refused = check_refused_words(naming_text)
        print(f"classification: {len(CLASSIFICATION)} functions take an environment, each says which value it follows; "
              f"refused words: {len(refused)} derived, equal in the schema, the CLI and the portal")

        # 5. negative cases: each must fail with a naming: message
        for entry, future in zip(invalid, negatives):
            rc, _, log = future.result()
            check(rc != 0 and "naming:" in log, f"negative case '{entry['label']}' did not fail with a naming: error")
        pool.shutdown()
        print(f"negative cases: {len(vectors['invalid'])} evaluated")

    if failures:
        print("\nFAILED:")
        for f in failures:
            print(f"  - {f}")
        return 1
    print("all naming checks passed")
    return 0


if __name__ == "__main__":
    os.environ.setdefault("AZURE_CORE_ONLY_SHOW_ERRORS", "true")
    sys.exit(main())
