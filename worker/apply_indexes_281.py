#!/usr/bin/env python3
"""Apply the 2.8.1 status indexes to both semester D1 databases and
verify them. Idempotent (IF NOT EXISTS). Uses the registered
custom.cloudflare credential surrogate, like deploy.py; no token
value is read or printed.

Usage: python3 apply_indexes_281.py
Prints one line per database: indexes present, and the rows_read of
the two pending-handler SELECTs against that database.
"""
import json, sys, urllib.request, urllib.error
sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request, read_response_body

ACCOUNT = "8d4f9c220c09468e237d76c25678d87d"
DATABASES = {
    "hw-grading": "773c143e-f287-438b-a2b8-1c64a4c32f8f",
    "hw-grading-2027sp": "102e36a6-ac43-4220-9137-310949f085a6",
}
INDEXES = [
    "CREATE INDEX IF NOT EXISTS jobs_status_created ON jobs (status, created_at)",
    "CREATE INDEX IF NOT EXISTS jobs_status_claim_expires ON jobs (status, claim_expires)",
    "CREATE INDEX IF NOT EXISTS jobs_status_graded_at ON jobs (status, graded_at)",
    "CREATE INDEX IF NOT EXISTS jobs_expires_at ON jobs (expires_at)",
]
EXPECTED = ["jobs_status_created", "jobs_status_claim_expires",
            "jobs_status_graded_at", "jobs_expires_at"]


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("redirect refused")


def query(uuid, sql, params=None):
    payload = {"sql": sql}
    if params is not None:
        payload["params"] = params
    data = json.dumps(payload).encode()
    req = urllib.request.Request(
        f"https://api.cloudflare.com/client/v4/accounts/{ACCOUNT}/d1/database/{uuid}/query",
        method="POST", data=data)
    req.add_header("Accept", "application/json")
    req.add_header("Content-Type", "application/json")
    add_surrogate_to_request(req, "custom.cloudflare",
                             allowed_hosts=["api.cloudflare.com"])
    try:
        with urllib.request.build_opener(NoRedirect()).open(req, timeout=60) as resp:
            return resp.status, json.loads(read_response_body(resp).decode())
    except urllib.error.HTTPError as e:
        raw = e.read()
        try:
            return e.code, json.loads(raw.decode())
        except Exception:
            return e.code, {"raw": raw.decode(errors="replace")}


def main():
    ok = True
    for name, uuid in DATABASES.items():
        for sql in INDEXES:
            status, d = query(uuid, sql)
            if status != 200 or not d.get("success"):
                ok = False
                print(f"{name}: FAILED {sql} -> http {status} {d.get('errors')}")
        status, d = query(uuid, "SELECT name FROM sqlite_master WHERE type='index'")
        names = []
        if status == 200 and d.get("success"):
            names = [r["name"] for r in d["result"][0]["results"]]
        missing = [i for i in EXPECTED if i not in names]
        if missing:
            ok = False
        print(f"{name}: indexes present: {[i for i in EXPECTED if i in names]}; missing: {missing}")
        # The two SELECTs the 2.8.1 pending handler runs, with a
        # cutoff that matches nothing live, to measure rows_read.
        for label, sql, params in [
            ("queued", "SELECT job_id, pkg, created_at, transcript FROM jobs "
                       "WHERE status = ? AND created_at > ? ORDER BY created_at",
             ["queued", "2999-01-01T00:00:00.000Z"]),
            ("expired-claims", "SELECT job_id, pkg, created_at, transcript FROM jobs "
                               "WHERE status = ? AND claim_expires <= ? AND created_at > ? "
                               "ORDER BY created_at",
             ["claimed", "2999-01-01T00:00:00.000Z", "2999-01-01T00:00:00.000Z"]),
        ]:
            status, d = query(uuid, sql, params)
            if status == 200 and d.get("success"):
                meta = d["result"][0].get("meta", {})
                print(f"{name}: pending SELECT ({label}) rows_read={meta.get('rows_read')}")
            else:
                ok = False
                print(f"{name}: pending SELECT ({label}) FAILED http {status} {d.get('errors')}")
    print("RESULT:", "OK" if ok else "INCOMPLETE")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
