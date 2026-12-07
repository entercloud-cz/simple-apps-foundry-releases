#!/usr/bin/env python3
"""Policy test of core's GitHub Actions workflows (ADR-0081 section 4, US16.07), as check-templates.py is for
the Azure DevOps templates. Offline; needs PyYAML.

It checks every workflow and every action (actions/*/action.yml) under pipelines/github/ (except tests/), core's
reusable workflows (.github/workflows/saf-*.yml: GitHub calls them there, and the release's mirror ships them), and the
sketches under tests/fixtures/good/ (among them the validation workflow `platform generate` writes into a GitHub
instance's platform-config, held equal to the CLI's rendering by the CLI's tests):
complete, compliant workflows that keep every rule exercised while core has few workflows of its own. Each
negative fixture (tests/fixtures/*.json: a rule, a base sketch and text patches) must make its rule fire, and
every rule has one.

The shared pipeline scripts (pipelines/azure-devops/scripts/, run by both providers) are held to the script rules
and the pinned tools (tools/tools.json) of check-templates.py (its ScriptRules, the rule IDs of SCRIPT_RULES) here
too, together with check-templates.py's negative fixtures that patch only scripts/ or tools/: on GitHub the same
scripts must meet the same rules.

Rules (W = workflow):
  W01 strict YAML: no duplicate keys, no anchors or aliases; a mapping with `on` and `jobs`.
  W02 triggers only push, pull_request, workflow_dispatch, workflow_call and schedule: never
      pull_request_target, workflow_run or another event that runs with the base repository's rights on
      someone else's code.
  W03 permissions: `permissions: {}` at the top, and every job sets its own mapping (never read-all or
      write-all), with only contents: read, actions: read and, in a sign-in job, id-token: write.
  W04 every action pinned by a full commit SHA, from an allowed owner (actions, azure), or core's own action at a
      release tag (<owner>/<repo>/pipelines/github/actions/<name>@vX.Y.Z, as platform-config's validation calls it);
      never docker://. A job-level `uses:` calls a local workflow (./.github/workflows/...) or core's reusable
      workflow at a release tag (<owner>/<repo>/.github/workflows/<file>@vX.Y.Z), as the caller file does (ADR-0081
      section 5).
  W05 sign-in: azure/login only in the jobs that may sign in to Azure (plan, deploy, preview, report and their
      -<suffix> forms), each with id-token: write and in an `environment` (the federated credential matches it,
      ADR-0081 section 6). id-token: write elsewhere only in the job `core` of a core workflow (no environment, no
      azure/login, its token asked for with the audience saf-core) and in a caller job that calls core's reusable
      workflow (a grant, no environment).
  W06 the untrusted build job (`build`, and `build-<suffix>`): permissions exactly contents: read, no environment,
      no outputs, no id-token, no azure/login (ADR-0029 at job level).
  W07 no secrets: no `secrets.` expression, no `secrets: inherit`, no `secrets:` passed to a reusable workflow.
  W08 no expression in `run:` text: untrusted values reach scripts only through `env:` (as T08).
  W09 no workflow writes $GITHUB_ENV or $GITHUB_PATH (and no script does, check-templates.py T37).
  W10 actions/checkout with `persist-credentials: false`.
  W11 runs-on exactly ubuntu-24.04: GitHub-hosted, a pinned image, never self-hosted or a larger runner.
  W12 every job has timeout-minutes, 1 to 360.
  W13 no continue-on-error, except on the step that sends the deploy event (scripts/report.sh).
  W14 an action of core (actions/<name>/action.yml) is a composite action without inputs (a caller passes it nothing
      it could trust), every `run:` step has shell bash, and its steps follow W04, W07, W08 and W09.
  W15 a reusable workflow of core (.github/workflows/saf-*.yml) is `on: workflow_call` without inputs or secrets; its
      job `core` reads the run's commit from its OIDC token (audience saf-core) and fetches that release; every other
      job needs `core` and checks the core it fetches against `core`'s commit (ADR-0081 section 4, open question 11).
  W16 the platform workflow (saf-platform.yml) takes the GitHub environments of its plan and deploy jobs and the federated
      credentials they sign in with from the outputs of the job `validate`, which reads them from `platform pipeline
      platform-names` and checks the caller's file against the CLI's; no name is built in the workflow (ADR-0084
      section 7: the platform environment's names drop the doubled word, an app environment's carry its name).
"""

from __future__ import annotations

import importlib.util
import json
import re
import sys
from pathlib import Path

import yaml

HERE = Path(__file__).resolve().parent
GITHUB = HERE.parent                                  # pipelines/github
REPO = GITHUB.parents[1]
CHECK_TEMPLATES = REPO / "pipelines" / "azure-devops" / "tests" / "check-templates.py"

ALL_RULES = {f"W{i:02d}" for i in range(1, 17)}
TRIGGERS = {"push", "pull_request", "workflow_dispatch", "workflow_call", "schedule"}
PERMISSIONS = {"contents": {"read"}, "actions": {"read"}, "id-token": {"write"}}
ACTION_OWNERS = {"actions", "azure"}
ACTION_RE = re.compile(r"^(?P<owner>[A-Za-z0-9-]+)/[A-Za-z0-9._-]+(?:/[A-Za-z0-9._/-]+)?@(?P<ref>[0-9a-f]{40})$")
LOCAL_WORKFLOW_RE = re.compile(r"^\./\.github/workflows/[A-Za-z0-9._-]+\.ya?ml$")
CORE_ACTION_RE = re.compile(r"^[A-Za-z0-9-]+/[A-Za-z0-9._-]+/pipelines/github/actions/[a-z0-9-]+@v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$")
CORE_WORKFLOW_RE = re.compile(r"^[A-Za-z0-9-]+/[A-Za-z0-9._-]+/\.github/workflows/[A-Za-z0-9._-]+\.ya?ml@v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$")
SIGN_IN_JOB_RE = re.compile(r"^(plan|deploy|preview|report)(-[a-z0-9-]+)?$")
CORE_SHA_CHECK = """[ "$(git -C "$core" rev-parse 'FETCH_HEAD^{commit}')" = "$SAF_CORE_SHA" ]"""
BUILD_JOB_RE = re.compile(r"^build(-[a-z0-9-]+)?$")
RUNNER = "ubuntu-24.04"


def load_check_templates():
    """check-templates.py as a module: its strict YAML loader, its Repo and the shared scripts' ScriptRules."""
    spec = importlib.util.spec_from_file_location("check_templates", CHECK_TEMPLATES)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


ct = load_check_templates()


def load_workflow(text: str, name: str) -> tuple[object, list[str]]:
    try:
        for event in yaml.parse(text, Loader=ct.StrictLoader):
            if isinstance(event, yaml.AliasEvent) or getattr(event, "anchor", None):
                return None, [f"W01 {name}: no YAML anchors or aliases"]
        return yaml.load(text, Loader=ct.StrictLoader), []
    except yaml.YAMLError as exc:
        return None, [f"W01 {name}: {exc}".replace("\n", " ")]


def expressions(node: object):
    """Every string in the tree."""
    if isinstance(node, dict):
        for k, v in node.items():
            yield str(k)
            yield from expressions(v)
    elif isinstance(node, list):
        for v in node:
            yield from expressions(v)
    elif isinstance(node, str):
        yield node


class WorkflowChecker:
    def __init__(self, workflows: dict[str, str]):
        self.workflows = workflows
        self.failures: list[str] = []

    def fail(self, rule: str, msg: str) -> None:
        self.failures.append(f"{rule} {msg}")

    def run(self) -> list[str]:
        for name, text in sorted(self.workflows.items()):
            doc, errors = load_workflow(text, name)
            self.failures.extend(errors)
            if errors:
                continue
            if is_action(name):
                self.action_rules(name, doc, text)
                continue
            if not isinstance(doc, dict) or "on" not in doc or not isinstance(doc.get("jobs"), dict) or not doc["jobs"]:
                self.fail("W01", f"{name}: a workflow is a mapping with `on` and `jobs`")
                continue
            self.w02_triggers(name, doc)
            self.w03_permissions(name, doc)
            self.w07_secrets(name, doc, text)
            if is_core_workflow(name):
                self.w15_core(name, doc)
            if is_platform_workflow(name):
                self.w16_platform_names(name, doc)
            for job_id, job in doc["jobs"].items():
                if not isinstance(job, dict):
                    self.fail("W01", f"{name}: job {job_id} is not a mapping")
                    continue
                self.job_rules(name, str(job_id), job)
        return self.failures

    def w02_triggers(self, name: str, doc: dict) -> None:
        on = doc["on"]
        events = [on] if isinstance(on, str) else list(on) if isinstance(on, (list, dict)) else []
        bad = sorted(str(e) for e in events if e not in TRIGGERS)
        if not events or bad:
            self.fail("W02", f"{name}: triggers only {sorted(TRIGGERS)} (got {bad or 'none'})")

    def w03_permissions(self, name: str, doc: dict) -> None:
        if doc.get("permissions") != {}:
            self.fail("W03", f"{name}: `permissions: {{}}` at the top: a job gets only what it asks for")

    def job_permissions(self, name: str, job_id: str, job: dict) -> dict:
        perms = job.get("permissions")
        if not isinstance(perms, dict):
            self.fail("W03", f"{name}: job {job_id} sets its own permissions as a mapping (never read-all or write-all)")
            return {}
        for scope, level in perms.items():
            if level not in PERMISSIONS.get(str(scope), set()):
                self.fail("W03", f"{name}: job {job_id}: permission {scope}: {level} is not allowed "
                                 "(contents: read, actions: read, id-token: write)")
        return perms

    def job_rules(self, name: str, job_id: str, job: dict) -> None:
        label = f"{name}: job {job_id}"
        perms = self.job_permissions(name, job_id, job)
        steps = [s for s in job.get("steps") or [] if isinstance(s, dict)]
        actions = [str(s["uses"]) for s in steps if "uses" in s]
        logs_in = any(a.split("@")[0] == "azure/login" for a in actions)
        signs_in = perms.get("id-token") == "write"
        # W04 pinned actions and reusable workflows
        self.w04_actions(label, actions)
        if "uses" in job:
            ref = str(job["uses"])
            if not (LOCAL_WORKFLOW_RE.match(ref) or CORE_WORKFLOW_RE.match(ref)):
                self.fail("W04", f"{label}: `uses: {ref}` must be a local workflow or core's reusable workflow at a release tag")
        # W05 sign-in
        runs = " ".join(str(s.get("run", "")) for s in steps)
        calls_core = "uses" in job and bool(CORE_WORKFLOW_RE.match(str(job["uses"])))
        core_job = job_id == "core" and is_core_workflow(name) and not logs_in and not job.get("environment") and "audience=saf-core" in runs
        if logs_in and not SIGN_IN_JOB_RE.match(job_id):
            self.fail("W05", f"{label}: only the plan, deploy, preview and report jobs sign in to Azure (azure/login)")
        if signs_in and not (SIGN_IN_JOB_RE.match(job_id) or core_job or (calls_core and not job.get("environment"))):
            self.fail("W05", f"{label}: id-token: write only in a sign-in job, in a core workflow's job core (audience saf-core), or as a caller's grant to core's reusable workflow")
        if logs_in and not signs_in:
            self.fail("W05", f"{label}: azure/login needs id-token: write in this job")
        if signs_in and SIGN_IN_JOB_RE.match(job_id) and not job.get("environment"):
            self.fail("W05", f"{label}: a sign-in job runs in an environment (the federated credential's subject names it)")
        # W06 the untrusted build job
        if BUILD_JOB_RE.match(job_id):
            if perms != {"contents": "read"} or "environment" in job or "outputs" in job or logs_in:
                self.fail("W06", f"{label}: the untrusted build job has only contents: read, no environment, no outputs and no sign-in")
        # W08, W09 run text; W10 checkout; W13 continue-on-error
        if "continue-on-error" in job:
            self.fail("W13", f"{label}: no continue-on-error on a job")
        for st in steps:
            run = st.get("run")
            self.run_text(label, run)
            uses = str(st.get("uses", ""))
            if uses.split("@")[0] == "actions/checkout" and (st.get("with") or {}).get("persist-credentials") != "false":
                self.fail("W10", f"{label}: actions/checkout with persist-credentials: false")
            if "continue-on-error" in st and not (isinstance(run, str) and "scripts/report.sh" in run):
                self.fail("W13", f"{label}: continue-on-error only on the deploy event's step (scripts/report.sh)")
        # W11 runner, W12 timeout (a job that calls a reusable workflow has neither)
        if "uses" not in job:
            if job.get("runs-on") != RUNNER:
                self.fail("W11", f"{label}: runs-on {RUNNER}")
            t = str(job.get("timeout-minutes", ""))
            if not t.isdigit() or not 1 <= int(t) <= 360:
                self.fail("W12", f"{label}: timeout-minutes 1 to 360")

    def w15_core(self, name: str, doc: dict) -> None:
        """W15 a core reusable workflow: called only, and every job runs exactly the core its OIDC token names."""
        if doc["on"] != {"workflow_call": {}}:
            self.fail("W15", f"{name}: a core workflow is `on: workflow_call: {{}}`: no other trigger, no inputs, no secrets")
        jobs = doc["jobs"]
        core = jobs.get("core")
        core_runs = " ".join(str(s.get("run", "")) for s in (core or {}).get("steps") or [] if isinstance(s, dict)) if isinstance(core, dict) else ""
        if "audience=saf-core" not in core_runs or "job_workflow_sha" not in core_runs or "rev-parse 'FETCH_HEAD^{commit}')\" = \"$sha\"" not in core_runs:
            self.fail("W15", f"{name}: the job core reads the run's commit from its OIDC token (audience saf-core) and checks the fetched release against it")
        for job_id, job in jobs.items():
            if job_id == "core" or not isinstance(job, dict):
                continue
            needs = job.get("needs")
            needs = [needs] if isinstance(needs, str) else needs or []
            checked = any(isinstance(s, dict) and CORE_SHA_CHECK in str(s.get("run", ""))
                          and (s.get("env") or {}).get("SAF_CORE_SHA") == "${{ needs.core.outputs.sha }}"
                          for s in job.get("steps") or [])
            if "core" not in needs or not checked:
                self.fail("W15", f"{name}: job {job_id} needs core and checks the core it fetches against core's commit")

    def w16_platform_names(self, name: str, doc: dict) -> None:
        """W16 saf-platform.yml: environments and credentials come from the CLI's names (job validate), never built here."""
        jobs = doc["jobs"]
        validate = jobs.get("validate")
        runs = " ".join(str(s.get("run", "")) for s in (validate or {}).get("steps") or [] if isinstance(s, dict)) if isinstance(validate, dict) else ""
        if "pipeline platform-names" not in runs or ".github.workflow" not in runs or "GITHUB_WORKFLOW_REF" not in runs:
            self.fail("W16", f"{name}: the job validate takes the names of the deploy from `platform pipeline platform-names` "
                             "and checks the caller's file (GITHUB_WORKFLOW_REF) against the workflow the CLI names")
        # Each output of validate is the step names' output of the same key, and that step reads the four names of this
        # run's environment: a swapped mapping would run the deploy in the plan's environment, without its approval.
        keys = ("planEnvironment", "deployEnvironment", "planCredential", "deployCredential")
        outputs = (validate or {}).get("outputs") if isinstance(validate, dict) else None
        if outputs != {k: f"${{{{ steps.names.outputs.{k} }}}}" for k in keys}:
            self.fail("W16", f"{name}: the job validate's outputs are exactly {', '.join(keys)}, each its step names' output of the same key")
        steps = [s for s in (validate or {}).get("steps") or [] if isinstance(s, dict) and s.get("id") == "names"] if isinstance(validate, dict) else []
        step = steps[0] if len(steps) == 1 else {}
        run = str(step.get("run", ""))
        if ((step.get("env") or {}).get("SAF_ENV_NAME") != "${{ needs.core.outputs.env }}"
                or f"for key in {' '.join(keys)}; do" not in run or 'jq -er ".github.$key"' not in run
                or 'printf \'%s=%s\\n\' "$key" "$value" >> "$GITHUB_OUTPUT"' not in run):
            self.fail("W16", f"{name}: the step names of the job validate writes the CLI's {', '.join(keys)} of this run's "
                             "environment (SAF_ENV_NAME from the job core), each under its own key")
        for job_id in ("plan", "deploy"):
            job = jobs.get(job_id)
            if not isinstance(job, dict):
                self.fail("W16", f"{name}: no job {job_id}")
                continue
            want_environment = f"${{{{ needs.validate.outputs.{job_id}Environment }}}}"
            want_credential = f"${{{{ needs.validate.outputs.{job_id}Credential }}}}"
            if job.get("environment") != want_environment:
                self.fail("W16", f"{name}: job {job_id} runs in the environment {want_environment} (the CLI's name), not one built in the workflow")
            credentials = [(s.get("env") or {}).get("SAF_SERVICE_CONNECTION") for s in job.get("steps") or [] if isinstance(s, dict) and "SAF_SERVICE_CONNECTION" in (s.get("env") or {})]
            if not credentials or any(c != want_credential for c in credentials):
                self.fail("W16", f"{name}: job {job_id} signs in with the credential {want_credential} (the CLI's name), not one built in the workflow")
        for text in expressions(doc):
            if "github-platform" in text or re.search(r"(?<![-\w])platform-(\$|\{)", text):
                self.fail("W16", f"{name}: a name of the platform deploy is built in the workflow ({text.strip()[:60]!r}); it comes from the job validate")

    def w04_actions(self, label: str, actions: list[str]) -> None:
        for a in actions:
            m = ACTION_RE.match(a)
            if CORE_ACTION_RE.match(a):
                continue
            if a.startswith("docker://") or not m or m.group("owner").lower() not in ACTION_OWNERS:
                self.fail("W04", f"{label}: `uses: {a}` must be an action of {sorted(ACTION_OWNERS)} pinned by a full commit SHA, or core's action at a release tag")

    def run_text(self, label: str, run: object) -> None:
        if isinstance(run, str):
            if "${{" in run:
                self.fail("W08", f"{label}: no expression in `run:` text; pass values through `env:`")
            if re.search(r"\bGITHUB_(ENV|PATH)\b", run):
                self.fail("W09", f"{label}: never $GITHUB_ENV or $GITHUB_PATH")

    def action_rules(self, name: str, doc: object, text: str) -> None:
        """W14 core's composite actions, with the step rules W04, W07, W08 and W09."""
        runs = doc.get("runs") if isinstance(doc, dict) else None
        if not isinstance(runs, dict) or runs.get("using") != "composite" or not isinstance(runs.get("steps"), list):
            self.fail("W14", f"{name}: core's action is a composite action (runs.using: composite, with steps)")
            return
        if isinstance(doc, dict) and doc.get("inputs"):
            self.fail("W14", f"{name}: core's action takes no inputs: a caller passes it nothing it could trust")
        steps = [st for st in runs["steps"] if isinstance(st, dict)]
        for st in steps:
            if "run" in st and st.get("shell") != "bash":
                self.fail("W14", f"{name}: every run step of an action has shell: bash")
            self.run_text(name, st.get("run"))
        self.w04_actions(name, [str(st["uses"]) for st in steps if "uses" in st])
        if any(re.search(r"\bsecrets\.", x) for x in expressions(doc)) or re.search(r"\$\{\{\s*secrets\b", text):
            self.fail("W07", f"{name}: no secrets in an action")

    def w07_secrets(self, name: str, doc: dict, text: str) -> None:
        if any(re.search(r"\bsecrets\.", s) for s in expressions(doc)) or re.search(r"\$\{\{\s*secrets\b", text):
            self.fail("W07", f"{name}: no secrets: workflows sign in with OIDC and the Apps' keys stay in Key Vault")
        for job_id, job in (doc.get("jobs") or {}).items():
            if isinstance(job, dict) and "secrets" in job:
                self.fail("W07", f"{name}: job {job_id} passes secrets to a reusable workflow")


def is_core_workflow(name: str) -> bool:
    """core's reusable workflows: .github/workflows/saf-*.yml of the repository (and a sketch named like one)."""
    return bool(re.match(r"^(@good/)?(\.github/workflows/)?saf-[a-z0-9-]+\.yml$", name))


def is_platform_workflow(name: str) -> bool:
    """core's platform workflow (and a sketch named like it)."""
    return bool(re.match(r"^(@good/)?(\.github/workflows/)?saf-platform\.yml$", name))


def is_action(name: str) -> bool:
    """core's actions/<name>/action.yml (and a sketch named like one)."""
    return name.rsplit("/", 1)[-1] in {"action.yml", "action.yaml"}


def workflows_on_disk() -> dict[str, str]:
    files: dict[str, str] = {}
    for path in sorted(GITHUB.rglob("*")):
        rel = path.relative_to(GITHUB).as_posix()
        if path.is_file() and path.suffix in {".yml", ".yaml"} and not rel.startswith("tests/"):
            files[rel] = path.read_text(encoding="utf-8")
    for path in sorted((REPO / ".github" / "workflows").glob("saf-*.yml")):
        files[f".github/workflows/{path.name}"] = path.read_text(encoding="utf-8")
    for path in sorted((HERE / "fixtures" / "good").glob("*.yml")):
        files[f"@good/{path.name}"] = path.read_text(encoding="utf-8")
    return files


def patched(files: dict[str, str], patches: list[dict]) -> dict[str, str]:
    out = dict(files)
    for p in patches:
        name = p["file"]
        if name not in out:
            raise KeyError(f"fixture patches unknown file {name}")
        if p["find"] not in out[name]:
            raise KeyError(f"fixture text not found in {name}: {p['find'][:60]!r}")
        out[name] = out[name].replace(p["find"], p["replace"], 1)
    return out


def script_rules() -> tuple[list[str], list[str], int]:
    """check-templates.py's ScriptRules on the shared scripts and tools, and its fixtures of those rules that patch only them."""
    repo = ct.Repo.from_disk()
    failures = ct.ScriptRules(repo).run_scripts()
    errors: list[str] = []
    covered: set[str] = set()
    count = 0
    for path in sorted((CHECK_TEMPLATES.parent / "fixtures").glob("*.json")):
        spec = json.loads(path.read_text(encoding="utf-8"))
        files = {p["file"] for p in spec["patches"]}
        if spec["rule"] not in ct.SCRIPT_RULES or not all(f.startswith(("scripts/", "tools/")) for f in files):
            continue
        count += 1
        result = ct.ScriptRules(repo.patched(spec["patches"])).run_scripts()
        if any(r.startswith(spec["rule"] + " ") for r in result):
            covered.add(spec["rule"])
        else:
            errors.append(f"{path.name}: expected script rule {spec['rule']} to fire; got {result or 'no failures'}")
    for rule in sorted(ct.SCRIPT_RULES - covered):
        errors.append(f"no script-only fixture of check-templates.py fires {rule} through ScriptRules")
    return failures, errors, count


def main() -> int:
    files = workflows_on_disk()
    failures = WorkflowChecker(files).run()
    for f in failures:
        print(f"FAIL {f}")

    fixture_errors: list[str] = []
    fixtures = sorted((HERE / "fixtures").glob("*.json"))
    covered: set[str] = set()
    for path in fixtures:
        spec = json.loads(path.read_text(encoding="utf-8"))
        covered.add(spec["rule"])
        try:
            mutated = patched(files, spec["patches"])
        except KeyError as exc:
            fixture_errors.append(f"{path.name}: {exc}")
            continue
        result = WorkflowChecker(mutated).run()
        if not any(r.startswith(spec["rule"] + " ") for r in result):
            fixture_errors.append(f"{path.name}: expected rule {spec['rule']} to fire; got {result or 'no failures'}")
    for rule in sorted(ALL_RULES - covered):
        fixture_errors.append(f"no negative fixture for {rule}")
    for e in fixture_errors:
        print(f"FAIL fixture {e}")

    script_failures, script_errors, script_fixtures = script_rules()
    for f in script_failures:
        print(f"FAIL script {f}")
    for e in script_errors:
        print(f"FAIL script fixture {e}")

    core = sum(1 for n in files if not n.startswith("@") and not is_action(n))
    actions = sum(1 for n in files if is_action(n))
    print(f"check-workflows: {core} workflow(s) and {actions} action(s) of core, {len(files) - core - actions} sketch(es), {len(fixtures)} negative fixtures; "
          f"the shared scripts' rules ({len(ct.SCRIPT_RULES)}) with {script_fixtures} script fixtures; "
          f"{len(failures) + len(script_failures)} policy failure(s), {len(fixture_errors) + len(script_errors)} fixture failure(s)")
    return 1 if failures or fixture_errors or script_failures or script_errors else 0


if __name__ == "__main__":
    sys.exit(main())
