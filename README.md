# Exam desk

Exam desk allocates university exam seats across isolated campuses. Exam controllers configure rooms and import candidates, students retrieve their published seats, and invigilators verify attendance and bind answer booklets.

## Run the demo

Requires Node.js 22.13 or later and npm.

```sh
npm ci
npm run demo
npm start
```

Open [Exam desk on localhost](http://127.0.0.1:3000). The demo creates one published session, 12 students, three invigilators, and two reserve halls in a local SQLite file under `data/`.

The demo command lists the campus code and sample usernames. It generates a random password for the demo accounts and saves it to `data/exams.sqlite.demo-credentials`, which Git ignores. If you use a custom `SQLITE_PATH`, the credentials file sits alongside that database. Set `SQLITE_PATH` to a new file before running the demo and starting the server if you need to replace an older demo.

For a real campus, use a separate database. Keep service credentials in the Git-ignored `.env` file and any roster files with initial passwords under `data/private/`. Provision the first controller from a trusted shell.

```powershell
$env:EXAM_ADMIN_PASSWORD = Read-Host 'Initial controller password' -MaskInput
npm run provision -- city-campus "City University" CONTROLLER Asia/Kolkata
Remove-Item Env:EXAM_ADMIN_PASSWORD
```

## Install Exam Desk as an app

Open Exam Desk over HTTPS or on localhost. In Chrome or Edge, use the browser’s **Install app** command or the in-app button when it appears. On an iPhone or iPad, open the app in Safari and use **Share → Add to Home Screen**. Launch Exam Desk from the installed icon and sign in with your campus account.

## Run an exam

On the controller’s **Exam sessions** page, select **Plan exam seating** to plan directly from course totals. Choose existing halls or enter how many new halls share a seat grid, add the student and accessible-place counts for each course, and choose or enter the invigilators for this session. Exam Desk generates seating and matches eligible invigilators. Review the seating chart and download **Seating CSV** before publishing. For new invigilators, use **Set password** in the Invigilators workspace if they need to sign in.

Plans created from totals use generated candidate IDs. To use named student accounts and individual seat lookup, use **New roster session** and follow the roster workflow below.

In each hall, students sharing a course or cohort must have at least one seat of separation horizontally, vertically, and diagonally. A chart created under the older rule can show a conflict notice. Use **Recalculate seating** to apply the current rule. Students with recorded attendance keep their assigned seats.

1. Add exam halls and mark individual seats as blocked. Mark wheelchair-accessible rooms and record their floor numbers.
2. Create an exam session and select its halls, including reserve capacity.
3. Upload the roster from the session. Use the [CSV template](public/roster-example.csv) or the JSON format below.
4. Add eligible invigilators from **Invigilators**, including any courses they teach. Generate seating and review the chart before publishing it with the appropriate student-to-invigilator ratio.
5. Students sign in with their registration number and password to view their seat and download a QR-coded slip. Invigilators get their hall sheet when the release window opens. They can scan tickets and booklets on a secure browser origin or enter codes with a keyboard or handheld scanner.
6. Controllers can close a selected hall or block individual seats using the chart. The system keeps unaffected seats in place and rolls back the change if valid reseating or invigilator coverage is unavailable. Connected students can see their updated assignments and download a fresh slip.
7. Download the attendance CSV and audit CSV or PDF. Complete the session to close student lookup and attendance.

### Roster formats

CSV uses the `kind` column with `courses`, `students`, and `enrollments` rows. Column names match the JSON keys. An upload is atomic. Invalid data is reported by CSV line or JSON array position.

```json
{
  "courses": [
    {"code": "CS301", "title": "Data Structures", "cohort": "CSE-3"}
  ],
  "students": [
    {"regNo": "REG001", "name": "Sample Student", "email": "student@example.invalid", "accessible": true}
  ],
  "enrollments": [
    {"regNo": "REG001", "courseCode": "CS301"}
  ]
}
```

Student identifiers, course codes, and cohort codes are normalized to uppercase. Enrollments may reference existing students and courses in the same campus. The optional student `password` supplies an initial credential or resets an existing one and revokes their current sessions. Use at least 12 characters and at most 72 UTF-8 bytes. Rows without a password preserve existing credentials. Newly imported students without one need a credential before they can sign in. Handle credential-bearing roster files as confidential data.

## Deployment

Copy `.env.example` to `.env` and set `POSTGRES_PASSWORD` and `EXAM_DB_PASSWORD` to different random hexadecimal secrets. Then run:

```sh
docker compose up --build -d
docker compose exec -e EXAM_ADMIN_PASSWORD app npm run provision -- city-campus "City University" CONTROLLER Asia/Kolkata
docker compose exec app npm run ops -- status
```

Set `EXAM_ADMIN_PASSWORD` in the invoking shell before the provisioning command. The bundled Compose stack binds HTTPS to loopback on port 8443 and uses Caddy's local CA. Trust that CA on the test device before opening [the HTTPS workspace](https://localhost:8443). Postgres and Redis are accessible inside the Compose network.

For a campus deployment, configure trusted TLS at the edge, PostgreSQL TLS and a non-superuser database role with `NOBYPASSRLS`, and TLS for a remote Redis instance. Enable secure cookies and use encrypted storage for the database, cache, and backups. Set `REPORT_SIGNING_KEY` to include an HMAC-SHA256 signature of the exact attendance CSV in the `X-Report-Signature` response header. Keep the PostgreSQL and Redis services private.

Platform operators can provision campuses, check service connectivity with `npm run ops -- status`, and export scoped operational logs with `npm run ops -- audit <campus-code>`. The `all` option reads the audit log one campus at a time. Give this shell access to platform operators only.

### Architecture and requirements

| SRS | Implementation |
| --- | --- |
| FR-01–03 | Tenant-scoped credentials, role permissions, configurable hall grids, transactional CSV and JSON imports |
| FR-04–06 | Exact usable and accessible capacity deficits, bounded constraint search, post-allocation validation |
| FR-07 | Atomic closure and capacity reductions, fixed unaffected seats, revision-aware student lookup |
| FR-08–09 | Random matching of eligible invigilators, conflicting-course exclusions, duty limits, release embargo |
| FR-10–11 | Published-only private seat lookup, PDF tickets, camera check-in, unique booklet binding and a browser retry queue |
| FR-12 | Timestamped append-only audit records, CSV and PDF audit reports, attendance CSV |
| NFR-06–09 | Database transactions and uniqueness constraints, PostgreSQL row-level security, bcrypt credentials, TLS configuration and publication gates |

PostgreSQL transaction locks serialize writes per campus. Redis supplies a shared seat cache and distributes live refresh signals between app instances. The application also uses a bounded local cache and polling fallback. Seat lookup keys contain the exam revision, so a completed move bypasses older cached assignments. During short network interruptions, attendance edits can be queued on the current browser and retried on reconnect. Local SQLite supports the demo and single-instance development.

Configure the production environment's availability, monitoring, encrypted snapshots and PostgreSQL WAL archiving separately. The SRS sets 99.9% availability, a five-minute recovery point, and a 15-minute recovery time. Confirm those targets through monitoring and restore drills in the deployment environment.

## Verification

```sh
npm test
```

The test suite covers 5,000 synthetic students across 100 halls, adjacency, accessible seating, capacity deficits, tenant and role boundaries, the duty embargo, unpublished charts, failed closure rollback, unchanged seats, duplicate booklets, and exports. The HTTP workflow uses SQLite by default. Set `TEST_DATABASE_URL` to a disposable PostgreSQL database with a non-superuser app role to run the workflow and row-level-security assertion against PostgreSQL.

To measure the SRS lookup target in staging, set `BASE_URL` and `SEAT_QUERIES_JSON` in the shell, then run `k6 run deployment/lookup-load.js`. The latter variable contains an array of objects with an exam ID and the authenticated student's cookie in the `exam_session=…` format. Use staging credentials and vary the data across accounts and sessions. The script checks p95 lookup latency at 2,000 requests per second. The full-stack load and recovery targets require verification on the target infrastructure.
