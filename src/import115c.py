import json
import re
import subprocess
from pathlib import Path

BASE = "https://markmystudent-backend-production.up.railway.app"
ADMIN_KEY = "SP_BOT_9X7K_2026"
SRC_PATH = Path.home() / "Downloads" / "merged_students_output.pre_30nov.bak.json"


def norm_room(val):
    return re.sub(r"^ROOM", "", re.sub(r"[^A-Z0-9]+", "", str(val or "").upper()))


def curl_request(method, url, payload=None):
    cmd = [
        "curl", "-sS",
        "-w", "\n%{http_code}",
        "-X", method,
        "-H", f"x-admin-key: {ADMIN_KEY}",
    ]
    data_str = None
    if payload is not None:
        cmd += ["-H", "Content-Type: application/json", "--data-binary", "@-"]
        data_str = json.dumps(payload)
    cmd.append(url)

    proc = subprocess.run(cmd, input=data_str, text=True, capture_output=True)
    if proc.returncode != 0:
        raise RuntimeError(proc.stderr.strip() or f"curl exited with {proc.returncode}")

    body, _, status = proc.stdout.rpartition("\n")
    return int(status), body


rows = json.loads(SRC_PATH.read_text(encoding="utf-8"))

dedup = {}
for r in rows:
    room = norm_room(r.get("allotted_classroom"))
    prev = norm_room(r.get("previous_classroom"))
    if room not in {"115C", "327B"} and prev != "327B":
        continue

    app_id = re.sub(r"\s+", "", str(r.get("application_id") or "")).upper()
    name = str(r.get("name") or "").strip()
    if not app_id or not name:
        continue

    dedup[app_id] = {
        "application_id": app_id,
        "usn": r.get("usn"),
        "name": name,
        "date_of_birth": r.get("date_of_birth"),
        "phone": r.get("phone"),
        "email": r.get("email"),
        "gender": r.get("gender"),
        "branch": r.get("branch") or "Computer Science and Engineering",
        "section": r.get("section") or "B",
        "allotted_classroom": "115C",
        "previous_classroom": "327B",
    }

payload = list(dedup.values())
missing_dob = [
    f"{x['application_id']} ({x.get('usn') or 'no USN'})"
    for x in payload
    if not x.get("date_of_birth") or x["date_of_birth"] in ("01-01-1970", "1970-01-01")
]

print(f"Uploading {len(payload)} unique 115C students...")
if missing_dob:
    print("Missing DOB:", ", ".join(missing_dob))

status, body = curl_request("POST", f"{BASE}/api/admin/import-students", payload)
print(f"Import HTTP {status}: {body}")
if status != 200:
    raise SystemExit(1)

check_status, check_body = curl_request("GET", f"{BASE}/api/admin/students?limit=1")
if check_status == 200:
    s = json.loads(check_body)
    print(
        f"\nDB Check -> totalStudents={s.get('totalStudents')}, "
        f"activated={s.get('activatedCount')}, missingDob={s.get('missingDobCount')}"
    )
else:
    print(f"\nDB Check HTTP {check_status}: {check_body}")
    