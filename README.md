# kloudsPanel Database Test Application (`DbTestApp`)

A comprehensive verification and testing application for **kloudsPanel** to test:
1. Automatic database provisioning (`render.yaml` and `devpanel.yaml`).
2. Automatic startup schema migrations with:
   - **Primary Keys (`PK`)**
   - **Foreign Keys (`FK`)** (`departments` ➔ `employees` ➔ `projects` ➔ `project_assignments`)
   - **Check Constraints (`CK`)** (Budget limits, rating ranges, salary minimums, status enum checks)
3. Initial seed data generation.
4. Interactive Schema & ER inspection.
5. Dynamic Table Creator (add new custom tables with columns, types, PKs, and FKs directly from the UI).
6. SQL Query Studio.

## Deploying to kloudsPanel

1. Push this repository to your GitHub account (or deploy directly from Git URL).
2. On kloudsPanel, click **New Project** or **Deploy Blueprint**.
3. Select this repository. The blueprint will auto-detect:
   - Web Service: `dbtest-app` (Node.js runtime)
   - Managed Database: `dbtest-postgres` (PostgreSQL 16, Database: `testdb`)
4. Click **Deploy Project**.
5. Once deployed, open the web app URL or inspect the database in **Database Studio** in kloudsPanel to see the auto-created tables and foreign key relationships in the ER visualizer!
