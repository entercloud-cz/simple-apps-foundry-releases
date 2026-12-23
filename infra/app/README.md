# infra/app: one app's resources

Templates deployed per app and environment, by the provisioning pipeline (ADR-0032) or, for `release.bicep` only,
also by the app's delivery pipeline (ADR-0029). The [module map](../README.md#module-map) says what each one
creates.

- **Provisioning units** (ADR-0048): `landing-zone.bicep` (`lz`), `release.bicep` (`release`), `frontdoor.bicep`
  (`frontdoor`) and `portal-vault-endpoint.bicep` (`pep`). A public website (ADR-0080) has its own landing zone,
  `website.bicep` with `website-resources.bicep`, in the same `lz` unit (both templates are in its fingerprint),
  and its company address through `frontdoor.bicep` (`modules/frontdoor/website-route.bicep`); it has no
  `release`, `entra` or `pep`. On a GitHub instance only, `github-federation.bicep` (`federation`, ADR-0090
  section 11) writes the delivery identity's GitHub credentials and a website's 365-day rule on its publish records;
  Azure DevOps plans never contain it. `units.json` holds each unit's fingerprint and the
  version since which it is current. After a unit's template, `.bicepparam` or revision changed, run
  `python3 infra/tests/check-infra.py --update-units`. `github` has no template: its `since` is every release's version
  (ADR-0092 section 1), since an app's delivery on GitHub runs the release its caller names.
- **Upgrade notes** (ADR-0049): `upgrades.yaml` has a note for each unit that changed in a version (level, restart,
  EN and CS text), and one for `github` in every version. `platform upgrades check` checks it in core CI.
- **`provisioning/`** holds provisioning's `.bicepparam` files, which read the JSON of
  `platform provisioning inputs`. **`delivery/`** holds the delivery pipeline's only `release.bicepparam` and the two
  names templates, evaluated with `bicep snapshot` and never deployed: `delivery-names.bicep` (the names the delivery
  reads) and `names.bicep` (the names provisioning reads).
- **One app never affects another** (AGENTS.md hard rule 10, ADR-0052): shared resources only as `existing`,
  plus allow-listed children named for the app. `check-infra.py` enforces it.
- **The env vars injected into the app container are a contract** (hard rule 9). Change them only together with
  `config/schema/app-manifest.schema.json`, `templates/` and
  [data-services.md](../../docs/architecture/data-services.md).

Changing a unit: the `provisioning-change` skill. Releases stamp `units.json` and `upgrades.yaml`:
[release-core](../../docs/runbooks/release-core.md).
