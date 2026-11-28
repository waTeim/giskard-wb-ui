#!/usr/bin/env python3
# /// script
# requires-python = ">=3.9"
# dependencies = ["kubernetes==31.0.0"]
# ///
"""Create or update the Kubernetes Secret with the UI's OIDC client secret and session key.

The Helm chart only references this Secret, through secret.name. The session key (the cookie
encryption key) is generated anew on every run. The script talks to the Kubernetes API with the
official Python client (pip install -r requirements.txt), using your kubeconfig
($KUBECONFIG or ~/.kube/config), or the service account when it runs in a pod. It applies the
Secret server-side, so the Secret carries no last-applied-configuration copy of the values.
"""

from __future__ import annotations

import argparse
import base64
import getpass
import os
import re
import secrets
import sys
from typing import NoReturn

PROG = os.path.basename(sys.argv[0])
FIELD_MANAGER = "giskard-wb-ui-oidc-secret"

DNS_SUBDOMAIN = re.compile(r"^[a-z0-9]([-.a-z0-9]*[a-z0-9])?$")
DNS_LABEL = re.compile(r"^[a-z0-9]([-a-z0-9]*[a-z0-9])?$")
SECRET_KEY = re.compile(r"^[-._a-zA-Z0-9]+$")

EXAMPLES = f"""\
examples:
  {PROG}                      prompts for the client secret
  {PROG} client-secret.txt
  pass show keycloak/giskard-ui | {PROG} -n my-namespace -
  {PROG} --client-secret "$SECRET" --context prod

The pods read the Secret at startup. Afterwards restart them (which signs everyone out,
because the session key is new):
  kubectl -n <namespace> rollout restart deployment -l app.kubernetes.io/name=giskard-wb-ui
"""


class Fail(Exception):
    """A user-facing error: printed without a traceback."""


def die(msg: str) -> NoReturn:
    raise Fail(msg)


def note(msg: str) -> None:
    print(msg, file=sys.stderr)


def parse_args(argv: list[str]) -> argparse.Namespace:
    p = argparse.ArgumentParser(
        prog=PROG,
        allow_abbrev=False,
        description=(
            'Create or update the Secret with the Keycloak client secret, read from FILE, from '
            'stdin ("-"), or from --client-secret, and a newly generated session key. With none of '
            "them, it prompts for the client secret without echoing. Trailing newlines are removed "
            "from values read from files or stdin. The namespace must already exist; by default it "
            "is the kubeconfig context's, like kubectl's."
        ),
        epilog=EXAMPLES,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    src = p.add_argument_group("client secret (at most one source; default: prompt on the terminal)")
    src.add_argument("file", nargs="?", metavar="FILE | -", help='read it from FILE, or from stdin ("-")')
    src.add_argument("--client-secret", metavar="VALUE",
                     help="take it from the argument (visible in shell history and ps)")

    tgt = p.add_argument_group("target")
    tgt.add_argument("-n", "--namespace",
                     help="namespace (default: the context's namespace, or the pod's when in a cluster, else default)")
    tgt.add_argument("--name", default="giskard-wb-ui-oidc",
                     help="Secret name, the chart's secret.name (default: %(default)s)")
    tgt.add_argument("--context", help="kubeconfig context (default: the current one)")
    tgt.add_argument("--client-secret-key", default="client-secret",
                     help="key for the client secret, secret.clientSecretKey (default: %(default)s)")
    tgt.add_argument("--session-secret-key", default="session-secret",
                     help="key for the generated session secret, secret.sessionSecretKey (default: %(default)s)")
    tgt.add_argument("--dry-run", action="store_true",
                     help="print the manifest (with the secret values) instead of applying it; "
                          "does not contact the cluster (without -n it still reads the kubeconfig)")

    a = p.parse_args(argv)
    if a.file is not None and a.client_secret is not None:
        p.error("give the client secret once: FILE, - or --client-secret")
    for k in (a.client_secret_key, a.session_secret_key):
        if not SECRET_KEY.match(k):
            p.error(f"invalid Secret key: {k}")
    if a.client_secret_key == a.session_secret_key:
        p.error("--client-secret-key and --session-secret-key must differ")
    if len(a.name) > 253 or not DNS_SUBDOMAIN.match(a.name):
        p.error(f"invalid Secret name: {a.name}")
    if a.namespace is not None and (len(a.namespace) > 63 or not DNS_LABEL.match(a.namespace)):
        p.error(f"invalid namespace: {a.namespace}")
    return a


def read_source(src: str, label: str) -> str:
    """The value from FILE or stdin ("-"), without trailing newlines."""
    if src == "-":
        return sys.stdin.read().rstrip("\r\n")
    try:
        with open(src, encoding="utf-8") as f:
            return f.read().rstrip("\r\n")
    except (OSError, UnicodeDecodeError) as e:
        die(f"cannot read the {label} file {src}: {e}")


def prompt(label: str) -> str:
    """Ask on the terminal, without echo."""
    # getpass falls back to reading stdin, with a warning, when there is no terminal: refuse instead.
    try:
        os.close(os.open("/dev/tty", os.O_RDWR | os.O_NOCTTY))
    except OSError:
        die(f"no terminal to prompt for the {label}: give FILE, - (stdin) or --client-secret")
    return getpass.getpass(f"{label}: ")


def check_value(value: str, label: str) -> None:
    if not value:
        die(f"the {label} is empty")
    if "\n" in value or "\r" in value:
        die(f"the {label} contains a line break")


def b64(value: str) -> str:
    return base64.b64encode(value.encode("utf-8")).decode("ascii")


def manifest(a: argparse.Namespace, client_secret: str, session_secret: str) -> dict:
    data = {a.client_secret_key: b64(client_secret), a.session_secret_key: b64(session_secret)}
    return {
        "apiVersion": "v1",
        "kind": "Secret",
        "metadata": {
            "name": a.name,
            "namespace": a.namespace,
            "labels": {"app.kubernetes.io/name": "giskard-wb-ui", "app.kubernetes.io/component": "oidc"},
        },
        "type": "Opaque",
        "data": data,
    }


def to_yaml(m: dict) -> str:
    """The manifest as YAML. Every scalar in it is a plain token, so no quoting is needed."""
    md = m["metadata"]
    lines = [f"apiVersion: {m['apiVersion']}", f"kind: {m['kind']}", "metadata:",
             f"  name: {md['name']}", f"  namespace: {md['namespace']}", "  labels:"]
    lines += [f"    {k}: {v}" for k, v in md["labels"].items()]
    lines += [f"type: {m['type']}", "data:"]
    lines += [f"  {k}: {v}" for k, v in m["data"].items()]
    return "\n".join(lines) + "\n"


SA_NAMESPACE = "/var/run/secrets/kubernetes.io/serviceaccount/namespace"


def kubernetes_modules():
    try:
        from kubernetes import client, config
    except ImportError:
        die("the kubernetes Python package is missing: pip install -r requirements.txt "
            "(or make venv, or uv run bin/create-oidc-secret.py)")
    return client, config


def in_cluster(a: argparse.Namespace) -> bool:
    """Use the pod's service account: in a pod, unless a kubeconfig context is asked for."""
    return not a.context and bool(os.environ.get("KUBERNETES_SERVICE_HOST"))


def default_namespace(a: argparse.Namespace) -> str:
    """The namespace kubectl would use: the context's, or the pod's service account's."""
    if in_cluster(a):
        try:
            with open(SA_NAMESPACE, encoding="utf-8") as f:
                return f.read().strip() or "default"
        except OSError:
            return "default"
    _, config = kubernetes_modules()
    try:
        contexts, current = config.list_kube_config_contexts()
    except Exception as e:  # ConfigException, missing file, bad YAML
        die(f"cannot load the Kubernetes configuration: {e}")
    ctx = current
    if a.context:
        ctx = next((c for c in contexts if c.get("name") == a.context), None)
        if ctx is None:
            die(f"no context {a.context} in the kubeconfig")
    return ((ctx or {}).get("context") or {}).get("namespace") or "default"


class Cluster:
    def __init__(self, a: argparse.Namespace):
        client, config = kubernetes_modules()
        self.ns = a.namespace
        try:
            if in_cluster(a):
                config.load_incluster_config()
            else:
                config.load_kube_config(context=a.context)
        except Exception as e:  # ConfigException, missing file, bad YAML
            die(f"cannot load the Kubernetes configuration: {e}")
        self.api_client = client.ApiClient()

    def apply_secret(self, body: dict) -> dict:
        # Server-side apply. The generated client cannot send application/apply-patch+yaml for a
        # Secret, so call the endpoint directly; JSON is valid YAML.
        return self.api_client.call_api(
            "/api/v1/namespaces/{namespace}/secrets/{name}", "PATCH",
            path_params={"namespace": self.ns, "name": body["metadata"]["name"]},
            query_params=[("fieldManager", FIELD_MANAGER), ("force", "true")],
            header_params={"Content-Type": "application/apply-patch+yaml", "Accept": "application/json"},
            body=body, response_type="object", auth_settings=["BearerToken"],
            _return_http_data_only=True,
        )


def run(a: argparse.Namespace) -> None:
    if a.client_secret is not None:
        client_secret = a.client_secret
    elif a.file is not None:
        client_secret = read_source(a.file, "client secret")
    else:
        client_secret = prompt("client secret")
    check_value(client_secret, "client secret")

    # A new key on every run. It only protects session cookies, so replacing it just ends sign-ins.
    session_secret = secrets.token_urlsafe(48)
    if a.namespace is None:
        a.namespace = default_namespace(a)
        if not DNS_LABEL.match(a.namespace):
            die(f"invalid namespace in the kubeconfig context: {a.namespace}")
    cluster = None if a.dry_run else Cluster(a)

    body = manifest(a, client_secret, session_secret)
    if cluster is None:
        sys.stdout.write(to_yaml(body))
        return

    cluster.apply_secret(body)
    note(f"Secret {a.namespace}/{a.name} applied, with a new session secret.\n"
         "Running pods keep the old values until restarted (this signs everyone out):\n"
         f"  kubectl -n {a.namespace} rollout restart deployment -l app.kubernetes.io/name=giskard-wb-ui")


def main(argv: list[str]) -> int:
    a = parse_args(argv)
    try:
        run(a)
    except Fail as e:
        note(f"{PROG}: {e}")
        return 1
    except KeyboardInterrupt:
        note("")
        return 130
    except Exception as e:
        # Only the Kubernetes client is imported lazily, so only its errors are handled here.
        try:
            from kubernetes.client.rest import ApiException
            from urllib3.exceptions import HTTPError
        except ImportError:
            raise e from None
        if isinstance(e, HTTPError):
            note(f"{PROG}: cannot reach the Kubernetes API: {e}")
            return 1
        if not isinstance(e, ApiException):
            raise
        status = e.status
        note(f"{PROG}: Kubernetes API error {status} {getattr(e, 'reason', '')}: {api_message(e)}")
        if status == 404 and "namespaces" in api_message(e):
            note(f"Create it first: kubectl create namespace {a.namespace}")
        if status == 403:
            note(f"Your account needs create and patch on secrets in {a.namespace}.")
        return 1
    return 0


def api_message(e: Exception) -> str:
    import json
    try:
        return json.loads(getattr(e, "body", "") or "").get("message", "")
    except (ValueError, AttributeError):
        return str(getattr(e, "body", "") or "")


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
