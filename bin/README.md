# bin/

Manual ops scripts. CI runs the same steps automatically on `main` pushes —
these are the fallbacks and the local equivalents.

| Script | Use |
| ------ | --- |
| `deploy-frontend.sh` | Redeploy the live site without a code change: rsyncs game files to the VPS and verifies the live hash matches the repo. Run from the repo root. |

Pipeline definition: `.github/workflows/deploy.yml` (validate → path-filtered
frontend/backend deploys → live hash verify). Backend docs: `backend/AI_BACKEND.md`.
