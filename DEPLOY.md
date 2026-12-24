# Deploy the SAP Cloud ALM Test Case Generator to BTP Kyma + Work Zone

This follows the **same pattern already used for the SAP Code Reviewer** in this
subaccount: plain `k8s/` manifests, images built in-cluster with Kaniko and pushed
to Kyma's internal Docker Registry, a standalone **SAP Approuter** doing the XSUAA
login in front of the app, and a Work Zone tile pointing at the gateway URL. The
whole cluster side is **one command** (`kubectl apply -k .`); the only manual
pieces are the BTP Cockpit clicks.

Run every command from this project folder (the one containing this file).

## Architecture

The app is the self-contained Node.js A2A agent (`testcase-generator/tcgen.mjs`,
UI at `/`, SAP AI Core backend). It has **no built-in auth in this deployment** —
everything in front of it provides access control:

```
Work Zone tile (external URL, new window)
      |  https://s4hpc-tcgen.a0967b4.kyma.ondemand.com
      v
Kyma Istio Gateway   (APIRule v2, noAuth, 900s timeout)
      |  http://s4hpc-tcgen-approuter:5000
      v
SAP Approuter        (XSUAA OAuth2 login + "Access" scope check)
      |  http://s4hpc-tcgen:8080  (internal ClusterIP)
      v
s4hpc-tcgen app      (Node.js UI + SAP AI Core generation)
```

The gateway is `noAuth` on purpose: a browser opening the tile carries no bearer
token, and an APIRule `jwt` handler cannot perform an interactive login. The
**Approuter** does the XSUAA auth-code flow and enforces the scope, then forwards
to the internal app (which runs with `AUTH_MODE=none`, reachable only from the
approuter via ClusterIP + NetworkPolicy).

## Resolved values (this deployment)

| Item | Value |
|---|---|
| Namespace | `s4pc` (shared commons — already exists) |
| App URL / tile target | `https://s4hpc-tcgen.a0967b4.kyma.ondemand.com` |
| XSUAA app name | `s4hpc-tcgen` |
| Scope | `s4hpc-tcgen!t<id>.Access` |
| Role collection | `Z_s4hpc_testcase_generator` |
| AI Core deployment id | `deccb24b09f3721c` (Claude model, resource group `growactivaite`, region `eu-central-1`) |
| HDI binding | `growactive-tools-hdi` (existing, shared; wired but not yet read by the app) |
| App image | `localhost:32137/s4hpc-tcgen:v1` |
| Approuter image | `localhost:32137/s4hpc-tcgen-approuter:v1` |
| Audit-proxy image (sidecar) | `localhost:32137/s4hpc-tcgen-audit-proxy:v1` |
| Registry (push, in-cluster) | `dockerregistry.docker-registry.svc.cluster.local:5000` |
| Registry (pull, node port) | `localhost:32137` (cluster-specific — confirm on your cluster) |

> **Cluster-specific values to confirm** before you start (they come from the
> cluster, and the two above are carried over from the Code Reviewer deployment on
> the same cluster):
> - Domain: `kubectl get configmap shoot-info -n kube-system -o jsonpath='{.data.domain}'`
>   — if it is **not** `a0967b4.kyma.ondemand.com`, change the host in
>   `k8s/apirule.yaml` and `PUBLIC_URL` in `k8s/deployment.yaml`.
> - Pull node port: `kubectl get dockerregistry default -n docker-registry -o jsonpath='{.status.internalAccess.pullAddress}'`
>   — if it is not `localhost:32137`, change the `image:` in `k8s/deployment.yaml`
>   and `k8s/approuter.yaml`.

---

## 0. One-time prerequisites

| # | What | Where / Notes |
|---|------|---------------|
| 0.1 | Kyma runtime provisioned, `kubectl` + `kubelogin` on PATH, context active | `kubectl get ns` triggers the browser OIDC login. |
| 0.2 | cluster-admin for your user | A ClusterRoleBinding to your email. |
| 0.3 | Kyma **docker-registry** community module enabled | Kyma Dashboard → Modify Modules → Community Modules → add `docker-registry`; wait `Ready`. Auto-creates the `dockerregistry-config` pull secret in `s4pc`. |
| 0.4 | SAP AI Core entitled, deployment `deccb24b09f3721c` running | Service key values go into `.env` (§1). |
| 0.5 | SAP Build Work Zone, **standard edition**, subscribed | BTP Cockpit → Instances & Subscriptions. |
| 0.6 | `Launchpad_Admin` role collection assigned to you | To build the Work Zone tile (§5). |
| 0.7 | This project pushed to a Git repo Kaniko can read | Public repo = no credentials. Set the repo in the two `k8s/build/kaniko-*.yaml` (§2). |

---

## 1. Provide the AI Core credentials (local `.env`, never committed)

```powershell
copy .env.kyma.example .env
```

Open `.env` and fill the four values from the SAP AI Core **service key**
(`clientid`, `clientsecret`, `url`, `serviceurls.AI_API_URL`). Already set for you:
`AICORE_DEPLOYMENT_ID=deccb24b09f3721c`, `AICORE_RESOURCE_GROUP=growactivaite`
(this deployment is **not** in `default` — `default` returns a 404), and
`AICORE_MODEL_FAMILY=anthropic` (confirmed a Claude model). This is the same AI Core
instance/deployment the SAP Code Reviewer uses (region `eu-central-1`).

`.env` is gitignored; `kubectl apply -k .` turns it into the `s4hpc-tcgen-secrets`
Secret automatically.

---

## 2. Build the two images in-cluster (Kaniko → internal registry)

The Kaniko jobs are already pointed at the public repo
`github.com/chaitanyacgk55/test-case-generator` (branch `main`) — no edit needed.
(If you fork/move the repo, update `--context=` in both `k8s/build/kaniko-*.yaml`.)

```powershell
kubectl apply -f k8s/build/kaniko-app.yaml
kubectl apply -f k8s/build/kaniko-approuter.yaml
kubectl apply -f k8s/build/kaniko-audit-proxy.yaml
kubectl -n s4pc wait --for=condition=complete job/kaniko-build-tcgen-app         --timeout=15m
kubectl -n s4pc wait --for=condition=complete job/kaniko-build-tcgen-approuter   --timeout=15m
kubectl -n s4pc wait --for=condition=complete job/kaniko-build-tcgen-audit-proxy --timeout=15m
```

Watch a build with `kubectl -n s4pc logs job/kaniko-build-tcgen-app -f`. The jobs
push `s4hpc-tcgen:v1`, `s4hpc-tcgen-approuter:v1`, and `s4hpc-tcgen-audit-proxy:v1`
to the internal registry. (The audit-proxy is a sidecar — see the audit-logging
section below.)

> The internal registry is development-grade (SAP does not recommend it for
> production). For production, push the two images to your org registry instead
> and change the `--destination` in the Kaniko jobs and the `image:` refs in
> `k8s/deployment.yaml` + `k8s/approuter.yaml` accordingly, adding an
> `imagePullSecret` for that registry.

**No Git / no Kaniko?** Build locally and push to the same internal registry over a
port-forward instead:

```powershell
# from this folder
docker build -t s4hpc-tcgen:v1 .
docker build -t s4hpc-tcgen-approuter:v1 ./approuter
# then tag/push to wherever your cluster pulls from (see your registry's docs)
```

---

## 3. Deploy the whole stack

```powershell
kubectl apply -k .
```

That single command (driven by `kustomization.yaml`) creates everything:

- `k8s/xsuaa.yaml` — XSUAA `ServiceInstance` + `ServiceBinding` (the BTP operator
  writes the credentials into `s4hpc-tcgen-xsuaa-binding`), including the role
  collection `Z_s4hpc_testcase_generator`.
- `k8s/networkpolicy.yaml` — allow gateway→approuter and approuter→app in `s4pc`.
- `k8s/deployment.yaml` + `k8s/service.yaml` — the app (ClusterIP, internal only).
- `k8s/approuter.yaml` — the Approuter Deployment + Service.
- `k8s/apirule.yaml` — the v2 APIRule (gateway → approuter).
- generated `s4hpc-tcgen-approuter-xsapp` ConfigMap (from `approuter/xs-app.json`).
- generated `s4hpc-tcgen-secrets` Secret (from the local `.env`).

Watch it come up:

```powershell
kubectl get pods -n s4pc -l app=s4hpc-tcgen -w
kubectl get pods -n s4pc -l app=s4hpc-tcgen-approuter -w
kubectl get apirule s4hpc-tcgen -n s4pc -o jsonpath='{.status.state}'   # Ready
kubectl logs -n s4pc deploy/s4hpc-tcgen -c server --tail=50            # agent started, AI Core configured
```

Opening the URL directly now 401/redirects to login — expected; the tile handles SSO.

> **On a fresh deploy**, the approuter pod may wait briefly while the BTP operator
> reconciles `s4hpc-tcgen-xsuaa-binding`; it recovers once the binding is `READY`.

---

## 4. Assign the role collection

`Z_s4hpc_testcase_generator` is created with the XSUAA instance. **Every user —
including you for testing — must have it**, or the approuter returns **403 after a
successful login**.

- BTP Cockpit → **Security → Users** → pick the user → **Role Collections** →
  **Assign Role Collection** → `Z_s4hpc_testcase_generator`.

After assigning, open the app in a **fresh/incognito window** so a new token carries
the `Access` scope.

---

## 5. Work Zone tile — auto-registered via the HTML5 App Repository

Instead of hand-creating a URL tile, this project publishes a small **launcher
HTML5 app** into the HTML5 Application Repository, so SAP Build Work Zone's
**"HTML5 Apps" content automatically lists** `SAP Test Case Generator` in the
Content Manager (no manual "Create → App"). The launcher redirects the browser to
the Kyma-hosted app, where the approuter does the XSUAA login.

Pieces: `work-zone/` (the deployer image + `resources/s4hpctestcasegenerator/`
= `manifest.json` + `xs-app.json` + `index.html` redirect), `k8s/html5-repo.yaml`
(the `html5-apps-repo` **app-host** instance), and `k8s/html5-deployer-job.yaml`
(the upload Job). These are **not** part of `kubectl apply -k .` — run them once:

```powershell
# 1. app-host instance + binding
kubectl apply -f k8s/html5-repo.yaml
kubectl get serviceinstance s4hpc-tcgen-html5-host -n s4pc -w     # READY true

# 2. build the deployer image (in-cluster)
kubectl apply -f k8s/build/kaniko-html5-deployer.yaml
kubectl -n s4pc wait --for=condition=complete job/kaniko-build-tcgen-html5-deployer --timeout=15m

# 3. upload the launcher app into the repo
kubectl apply -f k8s/html5-deployer-job.yaml
kubectl -n s4pc wait --for=condition=complete job/s4hpc-tcgen-html5-deploy --timeout=5m
kubectl -n s4pc logs job/s4hpc-tcgen-html5-deploy    # "Resources were successfully uploaded to Server"
```

Re-run only step 3 (delete + re-apply the Job) whenever you change the launcher
content; it replaces the app's content in the repo.

Then in Work Zone **Content Manager** (give it a few minutes / refresh):

1. The app **`SAP Test Case Generator`** now appears in the apps list (search for it).
2. Open your **Group** (e.g. `GrowActivAIte`) → **Apps** → toggle its **Assignment
   Status** on → **Save**.
3. Make sure it's placed in a **Page/Space** section, add the **App + Group + Space**
   to a **Role** (e.g. `Everyone`), and **Publish** the site.

> If it doesn't show up after a few minutes, open Content Manager →
> **Content Explorer / Channel refresh** (the "HTML5 Apps" channel), or re-open the
> Content Manager — Work Zone standard aggregates repo apps on a short interval.

---

## 6. End-to-end verification

1. Open the Work Zone site; the **SAP Test Case Generator** tile appears.
2. Click it → new window → XSUAA login (silent SSO if already logged in) → the app UI loads.
3. Upload a small functional design and generate — watch the pod:
   ```powershell
   kubectl logs -n s4pc deploy/s4hpc-tcgen -c server -f
   ```

---

## The s4pc governance brain (MCP) connection

Provisioned the **same way as the SAP Code Reviewer**: the app deployment carries
`BRAIN_MCP_URL=http://brain.s4pc.svc.cluster.local:3002/mcp`, `BRAIN_AUTH_HEADER=x-api-key`,
and `BRAIN_API_KEY` from an optional `brain-access` Secret in `s4pc`. The opaque key
goes in the **`x-api-key`** header, never `Authorization: Bearer` — the `s4pc` Istio
mesh validates `Authorization` as a JWT and would reject an API key there. The brain
does **not** use XSUAA.

- If the brain team already maintains a `brain-access` Secret in `s4pc` (the Code
  Reviewer uses the same one), nothing to do — `kubectl get secret brain-access -n s4pc`.
- Otherwise create it from `k8s/brain-access.example.yaml` (see that file).

> ⚠️ **Dormant today.** The current app bundle (`testcase-generator/tcgen.mjs`) has
> **no MCP/brain client** — it does not read `BRAIN_*`. This wiring is in place so the
> connection is ready for a future build that grounds generation in the brain (same
> as the `growactive-tools-hdi` binding below). It changes nothing in the running app
> until such a build ships. No egress NetworkPolicy is needed: the brain is in the
> same `s4pc` namespace and `s4pc` only default-denies *ingress*.

## XSUAA — this project has its own instance

`k8s/xsuaa.yaml` creates a **dedicated** XSUAA instance for this project —
`s4hpc-tcgen-xsuaa` (app name `s4hpc-tcgen`), **separate** from the Code Reviewer's —
and its binding `s4hpc-tcgen-xsuaa-binding`, which is mounted into the approuter
(`k8s/approuter.yaml`) so the approuter performs the XSUAA login and enforces the
`Access` scope. This is the project's own XSUAA instance + binding; the brain
connection above is independent of it.

## Audit logging into `AGENT_AUDIT_LOG` (the `growactive-tools-hdi` binding)

Because the agent ships as a prebuilt bundle (`tcgen.mjs`) we cannot modify, audit
logging is done by a tiny **sidecar** container, `audit-proxy`, that sits in the
agent pod and fronts it:

```
approuter ──▶ Service :8080 ──▶ [ audit-proxy :8080 ] ──▶ [ agent :8088 ]  (same pod, loopback)
                                        │
                                        └─▶ INSERT one row per generation into AGENT_AUDIT_LOG
```

The proxy streams every request/response through untouched (SSE, uploads,
downloads) and, **after** each generation response, writes one row via the pure-JS
`hdb` driver using the `growactive-tools-hdi` credentials (`HANA_CREDENTIALS`, from
the shared `growactive-tools-hdi-binding` Secret). Logging is best-effort in a
try/catch — it never delays or breaks a request, and if the Secret is absent it is
simply skipped.

What each column gets (and an honest limit):

| Column | Value | Source |
|---|---|---|
| `USER` | the logged-in user | decoded from the approuter-forwarded XSUAA JWT (`email`/`user_name`) |
| `AGENT_NAME` | `SAP Cloud ALM Test Case Generator` | env `AGENT_NAME` |
| `LLM_MODEL` | `sap-ai-core/deccb24b09f3721c (claude)` | env `LLM_MODEL` (constant — the bundle doesn't return the model id; edit if you know the exact served model name) |
| `TOKEN_CONSUMPTION` | `0` | **not observable at the HTTP boundary** — the bundle emits token usage only as OpenTelemetry attributes, never in the response. Exact tokens need a source-level hook inside the agent (which the Code Reviewer has). |
| `TIMESTAMP` | now (UTC) | proxy |
| `MESSAGE` | `POST /a2a/... -> 200 (1234ms)` (+ status/count if `AUDIT_SNIFF_RESPONSE=on`) | proxy |

Tuning (env on the `audit-proxy` container in `k8s/deployment.yaml`): `LLM_MODEL`,
`AGENT_NAME`, `AUDIT_PATHS` (which POST paths count as a generation),
`AUDIT_SNIFF_RESPONSE` (`on` to enrich MESSAGE from the JSON response).

> **Trade-off to know:** the sidecar is in the request path, so a bug there would
> affect serving. It is deliberately minimal (pure stream passthrough; auditing runs
> only after the response) and has its own health probes so Kyma restarts it if it
> fails. If you ever want logging fully out of the request path with exact tokens,
> that requires a source build of the agent that calls the logger internally — the
> same approach the SAP Code Reviewer uses.

Verify after a run:

```powershell
kubectl logs -n s4pc deploy/s4hpc-tcgen -c audit-proxy -f
# expect per generation:  [audit] row written — user@corp POST /a2a/jsonrpc -> 200 ...
```

Then query the table (SAP HANA Database Explorer, or see the earlier `SYS.TABLE_COLUMNS` query):
`SELECT * FROM "AGENT_AUDIT_LOG" ORDER BY "ID" DESC;`

`k8s/hana.yaml` (not applied here) reproduces the instance+binding if it ever has to
be recreated.

## Malware scanning on upload (SAP BTP Malware Scanning Service)

Same protection as the SAP Code Reviewer: every uploaded file is scanned by the
ClamAV-based **Malware Scanning Service** and infected files are rejected before
they are processed. Because the agent is a prebuilt bundle, the scan runs in the
**audit-proxy sidecar**, which intercepts each generation request, extracts the
uploaded file bytes from the A2A payload (base64 `fileWithBytes` / `bytes`), and
`POST`s each to the scanner (HTTP Basic auth, `application/octet-stream`) **before**
forwarding to the agent.

- **Malware found** → the proxy returns **HTTP 422** and the request never reaches the agent.
- **Scanner unreachable / errors** → **fail-closed** by default (**HTTP 503**, upload
  blocked). Set `MALWARE_SCAN_REQUIRED=false` on the sidecar to **fail-open**.
- **Not configured** (no `malware-access` Secret) → scanning is disabled and the proxy
  is a pure transparent passthrough — no behaviour change.

**Credentials** come from a Cloud Foundry **service key** on the shared
`malware-scanner` (`clamav`) instance (the Code Reviewer reuses the same one). Create
the `malware-access` Secret from `k8s/malware-access.example.yaml`, then roll the pod:

```powershell
cp k8s/malware-access.example.yaml k8s/malware-access.yaml   # gitignored; fill the 3 values
kubectl apply -f k8s/malware-access.yaml
kubectl -n s4pc rollout restart deploy/s4hpc-tcgen
```

Verify at startup and with the harmless **EICAR** test string (every scanner flags it):

```powershell
kubectl logs -n s4pc deploy/s4hpc-tcgen -c audit-proxy --tail=3
# expect: [audit-proxy] listening on :8080 -> ...  (hana=on, malware=on/fail-closed, ...)
```

Upload a clean file → generates normally; upload an EICAR file → the request is
rejected (422) and the pod logs `[audit] ... REJECTED malware ...`.

> Note: scanned upload requests are **buffered** in the sidecar (hence its 1Gi limit
> and the `UPLOAD_MAX_BYTES` cap, default 100 MB). Non-upload traffic (UI, SSE,
> downloads) still streams through untouched. Files passed to the agent as **URLs**
> (not inline bytes) are not proxy-scanned — keep `FILE_URL_ALLOWLIST` empty on the
> agent so only inline uploads are accepted.

## Agent API key (so generations work through the tile)

The packaged tester-release launcher **forces the agent into `AUTH_MODE=api-key`**
(it appends a random per-session `launcher:<key>` to `AUTH_API_KEYS` and advertises
`X-API-Key` in its agent card), regardless of `AUTH_MODE=none`. Callers reach the pod
through the approuter, which carries the XSUAA JWT — not that key — so without a fix
every `/a2a` call returns **401 "Credentials required: X-API-Key header"**, and the
Work Zone tile loads the UI but generations fail.

Fix: give the agent a **fixed** key (the launcher keeps it alongside its random one)
and have the **audit-proxy inject** it as `X-API-Key` on every forwarded request. One
Secret `s4hpc-tcgen-apikey` holds both halves (`AUTH_API_KEYS` for the agent,
`BACKEND_API_KEY` for the proxy). Create it (see `k8s/backend-apikey.example.yaml`):

```powershell
$KEY = node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
kubectl create secret generic s4hpc-tcgen-apikey -n s4pc `
  --from-literal=AUTH_API_KEYS="workzone:$KEY" --from-literal=BACKEND_API_KEY="$KEY" `
  --dry-run=client -o yaml | kubectl apply -f -
kubectl -n s4pc rollout restart deploy/s4hpc-tcgen
```

Startup log then shows `apikey-inject=on`, and `/a2a` calls through the proxy are
authorized. (The proper long-term fix is a server build of the agent that honors
`AUTH_MODE=none`; this makes the tester build usable behind the approuter today.)

---

## Common issues (same cluster as the Code Reviewer, so the same fixes apply)

| Symptom | Cause | Fix |
|---|---|---|
| `ImagePullBackOff` on `localhost:32137/...` | Image not built, module not `Ready`, pull secret missing, or node port changed | Run the Kaniko jobs (§2); check the DockerRegistry CR is `Ready`, `dockerregistry-config` exists in `s4pc`, and the `image:` node port matches `.status.internalAccess.pullAddress` |
| **503 "upstream connect error … timeout"** at the gateway | `s4pc` default-deny-ingress blocks the pod | `k8s/networkpolicy.yaml` must be applied (it is, via `apply -k .`) |
| Tile → **"RBAC: access denied"** | gateway `jwt` would expect a bearer token a browser lacks | Already handled — the APIRule is `noAuth`; the approuter does interactive login |
| Approuter — **"No UAA service found"** | `@sap/xsenv` ignores `VCAP_SERVICES` in a pod | Already handled — binding Secret mounted + `SERVICE_BINDING_ROOT=/bindings` |
| **503 "no healthy upstream"** (approuter) | httpGet probe hits the auth gate → NotReady | Already handled — approuter uses `tcpSocket` probes |
| **ERR_TOO_MANY_REDIRECTS** | `xs-app.json` `welcomeFile` self-redirect | Already handled — no `welcomeFile` |
| **403 after a successful login** | User lacks `Z_s4hpc_testcase_generator` | Assign it (§4); re-login in a fresh window |
| Long generation → **504** | proxy/gateway default ~15–30s | Already handled — APIRule `timeout: 900` + approuter destination `timeout:900000` |
| App log: `SAP AI Core settings missing` | `.env` incomplete | Fill all four AICORE_* service-key values + `AICORE_MODEL_FAMILY` (§1), then `kubectl apply -k .` and `kubectl rollout restart deploy/s4hpc-tcgen -n s4pc` |

---

## Upgrades

```powershell
# 1. Push code to your repo (code only)
# 2. Rebuild in-cluster (Jobs are immutable: delete + re-apply)
kubectl -n s4pc delete job kaniko-build-tcgen-app --ignore-not-found
kubectl apply -f k8s/build/kaniko-app.yaml
kubectl -n s4pc wait --for=condition=complete job/kaniko-build-tcgen-app --timeout=15m
# 3. Roll the Deployment (imagePullPolicy: Always re-pulls :v1)
kubectl rollout restart -n s4pc deploy/s4hpc-tcgen
kubectl rollout status  -n s4pc deploy/s4hpc-tcgen
```

Change routing/auth (`approuter/xs-app.json`) without an image rebuild:
`kubectl apply -k .` then `kubectl rollout restart deploy/s4hpc-tcgen-approuter -n s4pc`.
The tile URL is unchanged on upgrades.

## Teardown

```powershell
kubectl delete -k .
```

Then in BTP Cockpit delete the Work Zone tile and the role-collection assignments.
(The shared `growactive-tools-hdi` instance is **not** removed — it is not part of
`apply -k .`.)
