# Quality Monitoring API for other company apps

Other apps read data from Quality Monitoring with an **API key**. The Super Admin makes keys on
**Setup & Access → API Keys** in the admin panel and ticks which modules each key may read.

- A key can only **read** (GET). It can never add, change or delete anything.
- It reads only the modules ticked on it, for the whole plant.
- Excel and PDF downloads need **Allow downloads** on the key as well.
- The key is shown once, when it is made. Keep it secret; switch it off or delete it on the same page.

## How to call

Send the key in the `X-API-Key` header. Dates are `YYYY-MM-DD`. Answers are JSON.

```
curl -H "X-API-Key: qm_your_key" "http://<server>:4000/api/performance/overall"
```

| Answer | Meaning |
|---|---|
| 200 | The data |
| 401 | The key is wrong, deleted or switched off |
| 403 | The key does not have that module (or Allow downloads), or the request is not a GET |

## Useful addresses

| Module | Address | What it gives |
|---|---|---|
| Worker Performance | `GET /api/performance/overall` | Every worker's score since the start |
| Worker Performance | `GET /api/performance/workers?from=2026-12-01&to=2026-12-07` | Each worker's score for the dates |
| Worker Performance | `GET /api/performance/workers/<workerId>?from=…&to=…` | One worker's detail |
| Worker Performance | `GET /api/performance/weekly?week=2026-12-07` | Weekly scores (the week of that date) |
| Worker Performance | `GET /api/performance/weekly.xlsx?week=…` | Weekly scores as Excel (needs Allow downloads) |
| Quality Checks | `GET /api/quality-checks?from=…&to=…` | All checks of the dates, with their values |
| Exceptions | `GET /api/exceptions?from=…&to=…` | Exceptions raised by workers |
| Dashboard | `GET /api/dashboard` | Today's figures for the plant |
| Reports | `GET /api/reports/score-summary?from=…&to=…` | Score summary report |
| Machines | `GET /api/machines` | Machines |
| Employee Management | `GET /api/users` | Workers and staff |

Every other GET address the admin panel uses works the same way, as long as the key has its module.

## Reaching the server

The server runs on the plant network. An app on the internet can only reach it when the server is
opened to the internet (a port forward on the plant router, or a secure tunnel such as Cloudflare
Tunnel), or when a program inside the plant fetches the data and sends it to the online app.
