# Infinity MLOps: technical report

Self-healing MLOps platform for real-time bank fraud detection.

| | |
|---|---|
| Programme | Master SDIA, ENSET Mohammedia |
| Team | Badr Eddine Toubani (lead, platform and integration), Agrigah (MLOps), mustapha005 (full-stack) |
| Repository | [toubani12/infinity-mlops](https://github.com/toubani12/infinity-mlops) |
| Report state | `main` at the end of sprint 5, December 2026 |

## Contents

1. [Abstract](#1-abstract)
2. [Problem and objectives](#2-problem-and-objectives)
3. [Architecture](#3-architecture)
4. [Event contracts](#4-event-contracts)
5. [Data and model](#5-data-and-model)
6. [Online inference](#6-online-inference)
7. [Drift monitoring](#7-drift-monitoring)
8. [The self-healing agent](#8-the-self-healing-agent)
9. [Business backend](#9-business-backend)
10. [Analyst dashboard](#10-analyst-dashboard)
11. [Platform and deployment](#11-platform-and-deployment)
12. [Observability](#12-observability)
13. [Quality, CI and delivery](#13-quality-ci-and-delivery)
14. [Incidents and lessons](#14-incidents-and-lessons)
15. [Results, limits and next steps](#15-results-limits-and-next-steps)
16. [References](#16-references)

---

## 1. Abstract

Infinity MLOps scores card transactions as they arrive, watches the quality of its own model and repairs it when it degrades. A Spring Boot backend persists each transaction and publishes it on Kafka. A FastAPI service scores it with an XGBoost model loaded from the MLflow registry and logs every prediction to MinIO. A drift monitor built on Evidently compares the recent window with the reference data of the production model. When the data drifts or quality drops, a LangGraph agent qualifies the alert, retrains the model in a Kubernetes Job, evaluates the challenger against the champion behind a strict gate and asks an analyst to approve the promotion in the dashboard. On approval the registry alias moves and every inference replica hot-reloads the new model without dropping a request.

The whole loop runs end to end in CI on a kind cluster after every push to `main`: a deliberately weak champion, scored traffic, injected drift, an agent run, an approval and a promotion that the inference service ends up serving.

## 2. Problem and objectives

Card fraud is rare, adversarial and drifting. The reference dataset, the ULB Credit Card Fraud set, holds 284 807 transactions over two days with 492 frauds, a positive rate of 0.172 %. Features are `Time`, `Amount` and 28 anonymised PCA components `V1`..`V28`.

Three properties drive the design:

- **Imbalance.** Accuracy is meaningless at 0.17 % positives. The primary metric is the area under the precision-recall curve (PR-AUC), then recall at 90 % precision, the operating point an analyst team can absorb.
- **Drift.** Fraud patterns change. A model that is not watched silently loses recall, so the platform must detect drift and react without a manual investigation each time.
- **Control.** A wrong model in production either misses fraud or floods analysts. No model may reach production without passing a quantitative gate and a human approval.

Objectives fixed in the technical dossier:

| Objective | Target | Where it is checked |
|---|---|---|
| Baseline quality | PR-AUC ≥ 0.80 on the time-ordered test split | training run, model card |
| Latency | p95 < 50 ms for one prediction | gate (`training/evaluate.py`), load tests |
| Detection | `drift.detected` when drift share > 0.3 or PR-AUC drops > 5 points | `monitor/thresholds.py` |
| Safety | challenger promoted only if better on PR-AUC, not worse on recall at 90 % precision, p95 < 50 ms, and approved by a human | agent rules, dashboard |
| Delivery | every service built, tested and deployed by CI; the full loop proven on Kubernetes | `ci`, `build-images`, `e2e-kind` workflows |
| Quality | ≥ 70 % coverage on business code | coverage gates in every service |

## 3. Architecture

### 3.1 Components

Six application components share one Kafka bus and three storage systems. Two calls are synchronous on purpose: the dashboard talks to the backend over REST and Server-Sent Events, and the inference service reads the MLflow registry to load the current model. Everything else is an event.

```mermaid
flowchart LR
    subgraph Users
        AN([Analyst])
    end
    subgraph Business
        UI[frontend-next<br/>Next.js]
        API[backend-spring<br/>Spring Boot]
    end
    subgraph ML["Machine learning"]
        ML1[fastapi-ml<br/>XGBoost serving]
        DM[drift-monitor<br/>Evidently CronJob]
        AG[agents-langgraph<br/>LangGraph]
        RJ[retrain Job<br/>pipelines image]
    end
    subgraph Data["Data plane"]
        K[(Kafka KRaft)]
        PG[(PostgreSQL)]
        S3[(MinIO)]
        MLF[MLflow registry]
    end
    AN -- browser --> UI
    UI -- REST and SSE --> API
    API --> PG
    API <--> K
    ML1 <--> K
    ML1 -- prediction log --> S3
    ML1 -- "load @champion" --> MLF
    DM -- window and reference --> S3
    DM -- drift.detected --> K
    AG <--> K
    AG -- create Job --> RJ
    RJ -- "register @challenger" --> MLF
    AG -- "metrics, move alias" --> MLF
    AG -- checkpoints --> PG
    MLF --> PG
    MLF -- artifacts --> S3
```

| Component | Stack | Owner | Responsibility |
|---|---|---|---|
| [frontend-next](../../apps/frontend-next/README.md) | Next.js 16 App Router, TypeScript, Tailwind 4 | mustapha005 | live transactions, alerts, drift reports, model history, agent timeline and approval |
| [backend-spring](../../apps/backend-spring/README.md) | Spring Boot 3, Java 21, Flyway, Spring Kafka, JWT resource server | mustapha005 | business entry point, transactional outbox, projections of scores, drift reports and agent runs, approval commands |
| [fastapi-ml](../../apps/fastapi-ml/README.md) | FastAPI, XGBoost, aiokafka | Agrigah | `/predict`, batch scoring from Kafka, prediction log, hot reload |
| [drift-monitor](../../services/drift-monitor/README.md) | Evidently 0.7.23 | Agrigah | drift and quality report on the last window, `drift.detected` |
| [agents-langgraph](../../services/agents-langgraph/README.md) | LangGraph, PostgreSQL checkpointer, Kubernetes client | Badr | qualification, retrain Job, gate, approval interrupt, promotion |
| [pipelines](../../pipelines/README.md) | pandas, XGBoost, scikit-learn, MLflow | Agrigah | ingestion, validation, split, training, threshold, model card, registry operations |
| platform | Kafka KRaft, PostgreSQL 16, MinIO, MLflow, Prometheus, Grafana, Kustomize | Badr | local stack, manifests, CI/CD, contracts |

### 3.2 Scoring path

A transaction is persisted before anything else happens. The backend writes the row and an outbox marker in the same database transaction, and a relay publishes it afterwards, so a Kafka outage delays scoring but never loses a transaction ([ADR 0008](../adr/0008-transactional-outbox-backend.md)).

```mermaid
sequenceDiagram
    autonumber
    participant C as Client or seed script
    participant API as backend-spring
    participant PG as PostgreSQL
    participant K as Kafka
    participant ML as fastapi-ml
    participant S3 as MinIO
    participant UI as frontend-next
    C->>API: POST /api/transactions
    API->>PG: insert transaction, published_at = null
    API-->>C: 201 Created
    loop outbox relay
        API->>PG: select unpublished rows
        API->>K: transaction.raw keyed by transaction_id
        API->>PG: set published_at
    end
    K->>ML: batch of transaction.raw
    ML->>ML: predict_proba on the batch
    ML->>K: transaction.scored
    ML->>S3: buffer rows, flush hourly Parquet
    K->>API: transaction.scored
    API->>PG: store score, create alert when score ≥ threshold
    API-->>UI: SSE transaction and alert events
```

### 3.3 Self-healing loop

```mermaid
sequenceDiagram
    autonumber
    participant DM as drift-monitor
    participant K as Kafka
    participant AG as agents-langgraph
    participant KUBE as Kubernetes API
    participant JOB as retrain Job
    participant MLF as MLflow
    participant API as backend-spring
    participant UI as Analyst in the dashboard
    participant ML as fastapi-ml replicas
    DM->>K: drift.detected
    K->>AG: drift.detected
    AG->>AG: qualify: noise, real drift or data incident
    AG->>K: agent.events received, qualified
    AG->>KUBE: create Job retrain-run_id
    KUBE->>JOB: run pipelines retrain entrypoint
    JOB->>MLF: register version, alias @challenger
    AG->>KUBE: poll Job status
    AG->>MLF: read champion and challenger metrics
    AG->>AG: gate: PR-AUC, recall at 90 % precision, p95
    AG->>K: agent.events approval_requested
    Note over AG: graph interrupted, state checkpointed in PostgreSQL
    K->>API: agent.events
    API-->>UI: SSE run update with both models
    UI->>API: POST /api/agent/runs/{runId}/approve
    API->>K: agent.commands keyed by run_id
    K->>AG: approve
    AG->>MLF: move @champion to the challenger
    AG->>K: model.promoted
    K->>ML: model.promoted, one consumer group per pod
    ML->>MLF: load @champion, swap the reference
```

### 3.4 Storage

| Store | Content |
|---|---|
| PostgreSQL `infinity` | transactions, alerts, drift reports, model version events, agent runs and their events |
| PostgreSQL `mlflow` | MLflow tracking and registry |
| PostgreSQL `agent` | LangGraph checkpoints, which let a paused run survive a restart |
| MinIO `mlflow` | model artifacts |
| MinIO `datasets` | raw dataset, reference sample of each champion |
| MinIO `predictions` | prediction log, Parquet partitioned by `dt` and `hour` ([ADR 0009](../adr/0009-prediction-log-minio-hourly.md)) |
| MinIO `drift-reports` | Evidently HTML and JSON summaries |

Ports, environment variables and bucket layout are fixed in [runtime-conventions.md](../architecture/runtime-conventions.md).

## 4. Event contracts

Contracts are the source of truth between teams. Each topic has a JSON Schema in [`libs/contracts/events`](../../libs/contracts/events), an example message validated in CI, and a version suffix. A breaking change creates a `.v2` file next to `.v1`, which stays until every consumer has migrated.

| Topic | Producer | Consumers | Key | Retention |
|---|---|---|---|---|
| `transaction.raw` | backend-spring | fastapi-ml | `transaction_id` | 7 days |
| `transaction.scored` | fastapi-ml | backend-spring | `transaction_id` | 7 days |
| `drift.detected` | drift-monitor | agents-langgraph | `report_id` | 30 days |
| `agent.events` | agents-langgraph | backend-spring | `run_id` | 30 days |
| `agent.commands` | backend-spring | agents-langgraph | `run_id` | 30 days |
| `model.promoted` | agents-langgraph | fastapi-ml, backend-spring | `model_name` | 30 days |

Keys give ordering where it matters: all events of one transaction, or of one agent run, land on the same partition. The inference HTTP API is described in [`openapi/inference.v1.yaml`](../../libs/contracts/openapi/inference.v1.yaml).

Delivery is at least once everywhere, so every consumer is idempotent: alerts are unique per `transaction_id`, agent events are unique per `(run_id, seq)`, a redelivered `drift.detected` maps to the run it already started, and the agent ignores a command for a run it does not know.

## 5. Data and model

### 5.1 Pipeline

```mermaid
flowchart LR
    CSV[creditcard.csv<br/>or synthetic frame] --> ING[ingest<br/>normalise columns]
    ING --> VAL{validate}
    VAL -- errors --> STOP[DataValidationError]
    VAL -- ok --> PQ[(raw parquet<br/>MinIO datasets)]
    PQ --> SPLIT[time-ordered<br/>stratified split<br/>70 / 15 / 15]
    SPLIT --> TRAIN[XGBoost<br/>early stopping on valid]
    TRAIN --> EVAL[evaluate on test<br/>PR-AUC, recall at p90,<br/>ROC-AUC, p95 latency]
    EVAL --> THR[decision threshold<br/>max recall at 90 % precision]
    THR --> CARD[model card]
    CARD --> REG[register version<br/>alias @challenger]
    REG --> GATE{gate against<br/>@champion}
    GATE -- bootstrap or pass --> REF[reference sample<br/>for drift-monitor]
```

**Validation** checks the 31 expected columns, numeric types, missing and infinite values, negative amounts and labels outside `{0, 1}`. Extra columns and duplicated rows only warn: the real file has about a thousand duplicates.

**Split.** Rows are sorted by time and each class is cut at its own time quantiles, so every block keeps the global fraud rate and nothing from the future reaches an earlier block. A single cut time per boundary cannot keep the ratio because fraud intensity has its own day and night cycle. The split raises if any training row reaches into the test period, so test metrics are always measured on data strictly later than everything the model learned from.

**Model.** XGBoost with `scale_pos_weight` set to the negative to positive ratio of the training block, histogram trees, early stopping on validation PR-AUC.

| Parameter | Value |
|---|---|
| `n_estimators` / `early_stopping_rounds` | 1 500 / 60 |
| `max_depth` / `learning_rate` | 4 / 0.05 |
| `subsample` / `colsample_bytree` | 0.8 / 0.8 |
| `tree_method` / `eval_metric` | `hist` / `aucpr` |
| `scale_pos_weight` | 578.5 on the real training block |

### 5.2 Results of the current champion

Champion `fraud-xgb` version 1, trained on the full ULB dataset (`data_window` tag `time=0..172792`), run `9391a01f`, metrics on the held-out test block:

| Metric | Value | Target |
|---|---|---|
| PR-AUC | **0.797** | ≥ 0.80 |
| Recall at 90 % precision | **0.757** | as high as possible |
| ROC-AUC | 0.968 | informative only |
| p95 latency, one row | **1.37 ms** | < 50 ms |
| Best iteration | 407 of 1 500 | early stopping |

PR-AUC lands three thousandths under the 0.80 target on the strictly later test block, with ROC-AUC at 0.968. The gap is the cost of honest evaluation: the test block covers the last hours of the second day, which the model never saw, and holds only about 74 frauds, so each fraud weighs 1.4 % of recall. Recall at 90 % precision says what matters in operation: three frauds out of four are caught while nine alerts out of ten are real.

![MLflow run of the current champion: metrics, gate tags and source commit](img/08-mlflow-run.png)

*The champion's training run in MLflow: test metrics, the `gate_passed` and `gate_reasons` tags written by the gate, and the commit the run was trained from.*

### 5.3 Threshold and model card

Each training run picks the decision threshold with the highest recall at 90 % precision on the validation block, logs it as a metric and as a version tag, and attaches a `model_card.md` to the run: data window, split, metrics against the champion, gate result, threshold, parameters and known limitations. With `FRAUD_THRESHOLD=auto` the inference service applies the tagged threshold of the version it serves.

### 5.4 Registry

MLflow aliases replace the deprecated stages ([ADR 0003](../adr/0003-mlflow-aliases.md)). Training sets `@challenger`; only the gate in bootstrap mode or the agent after an approval moves `@champion`. A rollback moves `@champion` back to the version it replaced and publishes `model.promoted` with `reason: rollback` ([runbook](../runbooks/model-rollback.md)).

![MLflow registry with the champion and challenger aliases](img/07-mlflow-registry.png)

*The registry right after the bootstrap: version 1 carries both aliases, its data window and the URI of its drift reference.*

## 6. Online inference

| Method | Path | Behaviour |
|---|---|---|
| POST | `/predict` | score one transaction; 422 when a V feature is missing, 503 without a model |
| GET | `/model` | served name, version, alias, threshold, `last_reload_error` |
| POST | `/model/reload` | load the version behind the alias and swap it in |
| GET | `/health`, `/metrics` | health and Prometheus metrics |

**Batch scoring from Kafka.** An aiokafka consumer collects `transaction.raw` messages until `KAFKA_BATCH_SIZE` records or `KAFKA_MAX_WAIT_MS`, scores them in one `predict_proba` call and publishes `transaction.scored`. Offsets are committed only after the broker acknowledged every scored message, so a failed batch is rewound and retried. Invalid messages are counted and skipped instead of blocking the partition.

**Hot reload without downtime.** A reload loads the new model next to the current one and swaps the reference in a single assignment. Requests in flight finish on the model they started with. A test hammers `/predict` with 16 concurrent clients through successful and failed reloads and asserts that no request fails. Each replica subscribes to `model.promoted` with its own consumer group, `fastapi-ml-reload-<hostname>`: with one group shared by the replicas, Kafka would deliver each promotion to a single pod and the others would keep serving the old model.

**Load tests** (Locust, one uvicorn worker, 2 vCPU, Kafka and prediction log disabled, 40 s per step):

| Users | Requests/s | p50 | p95 | p99 | Failures |
|---|---|---|---|---|---|
| 2 | 154 | 7 ms | 10 ms | 13 ms | 0 |
| 5 | 273 | 12 ms | 20 ms | 26 ms | 0 |
| 20 | 313 | 53 ms | 84 ms | 280 ms | 0 |

```mermaid
xychart-beta
    title "/predict p95 latency against load, one worker"
    x-axis "Requests per second" [154, 273, 313]
    y-axis "p95 latency (ms)" 0 --> 100
    bar [10, 20, 84]
    line [50, 50, 50]
```

The service meets the p95 < 50 ms target up to about 270 requests per second on one worker. Scoring from a NumPy matrix instead of a one-row DataFrame was the decisive optimisation: building and validating the DataFrame cost about 4 ms of the 4.5 ms spent per prediction, and the same machine saturated at 125 requests per second before the change. Beyond saturation the answer is more replicas, which hot reload already supports.

## 7. Drift monitoring

drift-monitor is a one-shot job, run hourly by a Kubernetes CronJob (every five minutes in the demo overlay).

```mermaid
flowchart TD
    A[read the last WINDOW_HOURS<br/>of prediction Parquet] --> B{rows ≥ MIN_WINDOW_ROWS?}
    B -- no --> Z[stop, no report]
    B -- yes --> C[read the reference of the version<br/>behind @champion]
    C --> D[Evidently DataDriftPreset<br/>on v1..v28 and amount]
    C --> E[data incident signals<br/>missing features, out-of-range share]
    C --> F[PR-AUC and recall at p90<br/>on labelled rows]
    D & E & F --> G[write HTML and JSON report]
    G --> H{drift share > 0.3<br/>or PR-AUC drop > 0.05<br/>or missing feature<br/>or out-of-range > 0.05}
    H -- yes --> I[publish drift.detected]
    H -- no --> J[done]
```

Evidently picks the per-column test from the sample size: Kolmogorov-Smirnov up to 1 000 rows, normed Wasserstein distance above. A feature counts as missing when it is absent, null on more than 10 % of the window, or filled by one value that is rare in the reference, which is the signature of a default fill such as `0.0`. The reference follows the champion: each version carries a `reference_uri` tag, so after a promotion the next report compares against the data the new model was trained on.

**A run of the demo.** 1 500 normal transactions, then 3 000 from the `sudden` drift scenario of `pipelines/data/simulate_drift.py` (magnitude 1.5), all sent through the backend. One monitoring cycle over the 4 502 scored rows produced:

| Signal | Value | Threshold | Result |
|---|---|---|---|
| Drift share | 0.38 (11 of 29 columns) | 0.30 | crossed |
| PR-AUC on labelled rows | 0.684 against 0.797 for the reference | drop > 0.05 | crossed, −11.4 points |
| Recall at 90 % precision | 0.667 | informative | |
| Missing features, out-of-range share | none, 0 % | | no data incident |

![Drift reports in the dashboard](img/04-drift.png)

![One drift report: drifted features and model quality on labelled rows](img/05-drift-report.png)

## 8. The self-healing agent

### 8.1 Graph

The agent is a LangGraph state graph compiled with a PostgreSQL checkpointer. Every step publishes `agent.events` messages (`received`, `qualified`, `retrain_started`, `retrain_finished`, `evaluated`, `approval_requested`, `approved` or `rejected`, `promoted`, `completed`), so the dashboard timeline is a direct reflection of the graph.

```mermaid
stateDiagram-v2
    [*] --> receive
    receive --> qualify
    qualify --> escalate: data incident
    qualify --> end_noise: noise
    qualify --> retrain: real drift
    retrain --> evaluate: Job succeeded
    retrain --> fail: Job failed or timed out
    evaluate --> request_approval: gate passed
    evaluate --> keep_champion: gate failed
    request_approval --> await_approval
    await_approval --> promote: approve
    await_approval --> reject: reject
    escalate --> [*]
    end_noise --> [*]
    fail --> [*]
    keep_champion --> [*]
    promote --> [*]
    reject --> [*]
```

`await_approval` is a LangGraph interrupt. The run is checkpointed in PostgreSQL and resumed when the matching `agent.commands` message arrives, even if the agent pod restarted in between.

### 8.2 Rules decide, an optional LLM explains

Every decision is a rule with thresholds from the environment ([ADR 0007](../adr/0007-rules-only-agent.md)):

| Decision | Rule |
|---|---|
| Data incident | a feature is missing or the out-of-range share exceeds 0.05: escalate, never retrain on broken data |
| Noise | drift share ≤ 0.3 and PR-AUC drop ≤ 0.05 |
| Real drift | anything else: launch the retrain Job |
| Gate | `gate_passed` tag set by training, PR-AUC strictly better, recall at 90 % precision not worse, p95 < 50 ms |

`LLM_PROVIDER=none` is the default and the CI mode. With `ollama`, `anthropic` (default model `claude-haiku-5-5`) or `openai`, a model receives the report and the decision already taken and writes a short explanation attached to the `qualified` event. A timeout or an error drops the explanation, never the run. The same alert always produces the same decision, which is what makes the agent testable without a network.

### 8.3 Guardrails

- A closed tool list: read the report, launch the retrain Job, read MLflow metrics, request approval, move the alias. No shell and no free `kubectl`.
- The agent's ServiceAccount can create, get, list and watch Jobs and read pods and their logs, in the namespace `infinity` only.
- One retrain at a time: an alert that arrives while a run is active is attached to that run instead of starting a second one.
- The Job is built from a template mounted from a ConfigMap ([retrain contract](../architecture/retrain-contract.md)); the agent only changes its name, the run label and the trainer environment.
- Human approval is mandatory. A rejection keeps the champion and stores the reason.

### 8.4 Run status in the backend

The backend projects agent events into an `agent_run` row whose status the dashboard displays:

```mermaid
stateDiagram-v2
    [*] --> RUNNING: received
    RUNNING --> NOISE: completed as noise
    RUNNING --> ESCALATED: escalated
    RUNNING --> FAILED: failed
    RUNNING --> KEPT_CHAMPION: gate failed
    RUNNING --> AWAITING_APPROVAL: approval_requested
    AWAITING_APPROVAL --> PROMOTED: approved, promoted
    AWAITING_APPROVAL --> REJECTED: rejected
```

![Agent run started by the drift report above](img/06-agent-run.png)

*The run started by the report of section 7, captured on the Docker Compose stack. The alert is received and qualified as real drift with its reasons, then the run fails at the retrain step because Compose has no Kubernetes API to create the Job. On Kubernetes the same run continues to `retrain_started`, `evaluated`, `approval_requested` and, after the analyst's decision, `promoted`: that path runs on every push to `main` in the `e2e-kind` workflow.*

## 9. Business backend

### 9.1 Data model

Flyway migrations `V1` to `V4` create the business schema:

```mermaid
erDiagram
    transactions ||--o| alerts : "raises at most one"
    agent_run ||--o{ agent_run_event : "has ordered"
    drift_report |o--o{ agent_run : "starts"
    transactions {
        uuid transaction_id PK
        timestamptz occurred_at
        timestamptz received_at
        float amount
        float_array features "28 values"
        smallint label
        float fraud_score
        boolean is_fraud
        varchar model_version
        timestamptz scored_at
        timestamptz published_at "outbox marker"
    }
    alerts {
        uuid id PK
        uuid transaction_id FK "unique"
        float fraud_score
        varchar status "OPEN ACKNOWLEDGED CLOSED"
        timestamptz created_at
        timestamptz updated_at
    }
    drift_report {
        uuid report_id PK
        timestamptz detected_at
        int window_rows
        float drift_share
        varchar_array drifted_features
        varchar_array missing_features
        float out_of_range_share
        float pr_auc
        float reference_pr_auc
        varchar model_version
        varchar report_uri
    }
    model_version_event {
        uuid event_id PK
        uuid run_id
        varchar model_name
        varchar version
        varchar alias
        varchar previous_version
        varchar reason
    }
    agent_run {
        uuid run_id PK
        varchar status
        uuid report_id
        varchar last_step
        varchar champion_version
        float champion_pr_auc
        varchar challenger_version
        float challenger_pr_auc
        boolean gate_passed
        varchar command_action
        varchar decided_by
        varchar decision_reason
        varchar promoted_version
        bigint row_version "optimistic lock"
    }
    agent_run_event {
        uuid event_id PK
        uuid run_id FK
        int seq "unique per run"
        varchar step
        varchar decision
        boolean requires_approval
        varchar payload
    }
```

### 9.2 API

| Endpoint | Role | Purpose |
|---|---|---|
| `POST /api/auth/dev-token` | public, local profile only | issue a signed JWT for a chosen name and role |
| `GET /api/transactions`, `GET /api/transactions/{id}` | analyst | paginated transactions with scores |
| `GET /api/alerts`, `PATCH /api/alerts/{id}` | analyst | list, acknowledge, close |
| `GET /api/drift/reports`, `GET /api/drift/reports/{id}` | analyst | drift reports |
| `GET /api/models/versions` | analyst | champion history |
| `GET /api/agent/runs`, `GET /api/agent/runs/{runId}` | analyst | runs and timelines |
| `POST /api/agent/runs/{runId}/approve` / `reject` | admin | publish `agent.commands`; a reason is required on reject |
| `GET /api/stream/...` | analyst | SSE streams of scored transactions, alerts and agent events |

Security is a Spring resource server validating HMAC-signed JWTs with two roles, `analyst` and `admin`. The approval command carries the actor taken from the token, never from the request body.

## 10. Analyst dashboard

Next.js App Router with server components by default and client components only where state or SSE requires it. The typed API client lives in `src/lib/api`. Streams reconnect with jittered exponential backoff, reload the rows missed during the gap and end the session cleanly when the token expires.

| | |
|---|---|
| ![Sign in](img/01-login.png) | ![Live transactions](img/02-transactions.png) |
| Development sign-in with a role | Live transactions over SSE with score and model version |
| ![Alerts](img/03-alerts.png) | ![Drift report](img/05-drift-report.png) |
| Alerts to acknowledge or close | One drift report, feature by feature |

## 11. Platform and deployment

### 11.1 Local stack

`make up` starts Kafka in KRaft mode ([ADR 0002](../adr/0002-kafka-kraft.md)), PostgreSQL, MinIO and MLflow, then creates topics and buckets; `make up-apps` adds the application services, Prometheus and Grafana. Host ports are overridable from `infra/env/.env` so the stack runs next to other projects.

### 11.2 Kubernetes

One Kustomize base and two overlays ([ADR 0005](../adr/0005-kustomize-overlays.md)):

```mermaid
flowchart TB
    subgraph base["k8s/base"]
        direction LR
        NS[namespace infinity]
        DS[kafka, postgres,<br/>minio, mlflow]
        APPS[backend-spring, fastapi-ml,<br/>frontend-next, agents-langgraph]
        CJ[drift-monitor CronJob]
        OBS[prometheus, grafana]
        NP[network policies]
    end
    JOBS["k8s/jobs<br/>retrain Job template<br/>as ConfigMap"]
    MK["overlays/minikube<br/>low limits, drift every 5 min,<br/>NodePorts, local secrets"]
    KIND["overlays/ci-kind<br/>images tagged ci loaded into kind,<br/>one replica each"]
    base --> MK
    base --> KIND
    JOBS --> base
```

**Network policies.** Ingress is denied by default in the namespace; each flow is then allowed explicitly: `allow-kafka`, `allow-postgres`, `allow-minio`, `allow-mlflow`, `allow-backend-spring`, `allow-frontend-next`, `allow-grafana`, `allow-prometheus`, and the scrape rules for fastapi-ml and the agent. `make minikube` with `MINIKUBE_CNI=calico` starts a CNI that enforces them.

**Service links.** Every pod template sets `enableServiceLinks: false`. Kubernetes otherwise injects `<SERVICE>_PORT=tcp://…` variables for every Service, and two of them collided with real configuration (section 14).

**Retraining as a Job.** The agent creates a Job per run from the template in `k8s/jobs` ([ADR 0004](../adr/0004-retrain-kubernetes-job.md)). Training gets its own resources and logs, fails without taking the agent down, and is visible with plain `kubectl get jobs`.

## 12. Observability

Prometheus discovers the service endpoints in the namespace through Kubernetes EndpointSlices and Grafana provisions the Infinity dashboard from the repository ([observability runbook](../runbooks/observability.md)).

| Service | Metrics |
|---|---|
| fastapi-ml | `http_request_duration_seconds`, `predictions_total{model_version}`, `fraud_score`, `served_model_info`, `model_reloads_total`, `kafka_batch_size`, `kafka_messages_total`, `prediction_log_rows_total` |
| agents-langgraph | `agent_drift_alerts_total`, `agent_drift_share`, `agent_runs_started_total`, `agent_runs_finished_total`, `agent_active_run`, `agent_events_published_total` |
| backend-spring | Spring Boot Actuator and Micrometer: HTTP, JVM, Kafka listeners |

![Grafana dashboard during the demo](img/09-grafana.png)

*The provisioned dashboard during the demo run: scoring throughput and batch sizes from Kafka, the fraud rate per model version, the outbox publishing rate of the backend, and the drift share stepping from 0 to 0.38 across the 0.30 threshold.*

## 13. Quality, CI and delivery

### 13.1 Workflows

```mermaid
flowchart LR
    PR[pull request] --> CL[commit-lint<br/>headers, PR title,<br/>no tool attribution<br/>in commits or body]
    PR --> CI[ci<br/>path-filtered jobs]
    PR --> BI[build-images<br/>changed services]
    CI --> GATE{ci-gate}
    CL --> MERGE[rebase merge<br/>by the lead]
    GATE --> MERGE
    BI --> MERGE
    MERGE --> MAIN[push to main]
    MAIN --> CI2[ci]
    MAIN --> BI2[build-images<br/>push to GHCR by SHA]
    MAIN --> E2E[e2e-kind<br/>full loop on kind]
```

`ci` runs one job per component, selected by a paths filter, and a single `ci-gate` job that aggregates them for branch protection, so a change to the dashboard does not wait for the Java build ([ADR 0001](../adr/0001-monorepo.md)). `e2e-kind` builds every image, loads them into a kind cluster, applies the `ci-kind` overlay and runs [`scripts/e2e/demo-short.sh`](../../scripts/e2e/demo-short.sh): a weak champion is bootstrapped, transactions are scored, drift is injected, the agent retrains and asks for approval, the script approves, `@champion` moves from v1 to v2 and the script checks that fastapi-ml serves v2.

### 13.2 Tests and coverage

Every service fails its test run under 70 % coverage on business code. Figures from the sprint 5 runs:

| Service | Tests | Coverage | Gate |
|---|---|---|---|
| pipelines | 84 | 98.0 % | `--cov-fail-under=70` |
| fastapi-ml | 61 | 98.8 % | `--cov-fail-under=70` |
| drift-monitor | 29 | 97.4 % | `--cov-fail-under=70` |
| agents-langgraph | 58 | 94.2 % | `--cov-fail-under=70` |
| backend-spring | 88 | 96.8 % lines | JaCoCo `check` in `verify` |
| frontend-next | 72 | 90.2 % lines, 82.0 % branches | Vitest thresholds in `npm test` |

The backend integration tests run on real PostgreSQL and Kafka with Testcontainers. The contracts package validates every example message against its schema.

### 13.3 Workflow rules

- One branch per deliverable, Conventional Commits, PRs under 400 changed lines, rebase merge and a linear history ([ADR 0006](../adr/0006-rebase-merge-linear-history.md)).
- The `commit-msg` hook and the `commit-lint` workflow share one pattern list, so the local check and CI cannot drift apart.
- Five sprints and about 120 issues and pull requests, each one in a sprint milestone.

## 14. Incidents and lessons

| Symptom | Root cause | Fix |
|---|---|---|
| `e2e-kind` never passed; MLflow in CrashLoopBackOff with `'tcp://10.96.16.136:5000' is not a valid integer` | Kubernetes injects `MLFLOW_PORT=tcp://…` for the Service named `mlflow`, and the MLflow CLI reads `MLFLOW_PORT` as its port | `enableServiceLinks: false` on every workload ([#106](https://github.com/toubani12/infinity-mlops/pull/106)); the audit found Kafka also turning injected `KAFKA_*` variables into broker settings |
| MLflow killed about 90 s after start in kind, nothing in its logs | MLflow 3 starts seven job-executor workers of about 200 MB each, so the pod hit its 1 GiB limit | `MLFLOW_SERVER_ENABLE_JOB_EXECUTION=false`: memory dropped from 1 024 MiB to 355 MiB ([#106](https://github.com/toubani12/infinity-mlops/pull/106)) |
| `make up` failed on a fresh machine | MinIO stopped publishing `minio/minio` and `minio/mc` on public registries | Bitnami legacy images ([#78](https://github.com/toubani12/infinity-mlops/pull/78)) |
| MLflow exited at startup | SQLAlchemy resolves `postgresql://` to psycopg 3, the image only had psycopg2 | psycopg 3 in the MLflow image ([#78](https://github.com/toubani12/infinity-mlops/pull/78)) |
| `uv sync` tried to compile XGBoost with CMake on Apple Silicon | `xgboost-cpu` only ships Linux and Windows wheels | platform markers: full wheel on macOS, CUDA-free build in Linux images ([#96](https://github.com/toubani12/infinity-mlops/pull/96)) |
| Drift reports missed a broken feature | a feature null on only part of the window passed the absent-column check | missing share and default-fill detection ([#64](https://github.com/toubani12/infinity-mlops/pull/64)) |
| Dashboard froze after a gateway timeout | the SSE stream closed and was not reopened | jittered reconnect, missed-row reload, 401 detection ([#82](https://github.com/toubani12/infinity-mlops/pull/82)) |
| Flaky tests on CI runners | tests depended on runner speed | assert the property, not a timing ([#50](https://github.com/toubani12/infinity-mlops/pull/50), [#98](https://github.com/toubani12/infinity-mlops/pull/98)) |
| Next.js advisories on cache and image handling | `next` 16.4.3 | upgrade to 16.5.3 ([#121](https://github.com/toubani12/infinity-mlops/pull/121)) |

Two lessons stand out. Running the full loop on a real cluster in CI caught both MLflow failures, which no unit test could have shown. And the cheapest reliability work was removing implicit inputs: injected environment variables, default workers, timing assumptions.

## 15. Results, limits and next steps

**Delivered.** Real-time scoring through Kafka with an outbox, prediction logging, drift and quality monitoring, an agent that retrains, gates and asks for approval, zero-downtime promotion and rollback, an analyst dashboard with live streams and the approval screen, Kubernetes manifests with network policies, metrics and dashboards, and a CI that proves the loop end to end on every push to `main`.

**Limits.**

- The champion reaches PR-AUC 0.797 on the strictly later test block, just under the 0.80 target; feature engineering on `Time` and `Amount` and tuning on a rolling validation would be the next lever.
- Labels arrive with the transaction in the demo. In production, chargebacks come days later, so the PR-AUC signal of the drift monitor would lag and drift share would carry the early warning alone.
- Kafka runs as one broker and MinIO as one node: enough for the demo and CI, not for production.
- The development sign-in issues tokens itself; production needs an identity provider in front of the resource server.
- Under Docker Compose the agent stops at `retrain_started`, because there is no Kubernetes API to create the Job. The full loop needs minikube or kind.

**Next steps.** Delayed labels and a shadow evaluation of the challenger on live traffic before approval, a canary rollout at the replica level, an external identity provider, and multi-broker Kafka with replicated MinIO for a production overlay.

## 16. References

- Architecture: [overview](../architecture/overview.md), [runtime conventions](../architecture/runtime-conventions.md), [retrain contract](../architecture/retrain-contract.md)
- Decisions: [ADR index](../adr/README.md)
- Operations: [local stack](../runbooks/local-stack.md), [minikube](../runbooks/minikube.md), [CI](../runbooks/ci.md), [observability](../runbooks/observability.md), [demo](../runbooks/demo.md), [drift incident](../runbooks/incident-drift.md), [model rollback](../runbooks/model-rollback.md), [stuck agent run](../runbooks/agent-stuck-run.md)
- Contracts: [`libs/contracts`](../../libs/contracts/README.md)
- Dataset: A. Dal Pozzolo, O. Caelen, R. A. Johnson, G. Bontempi, *Calibrating Probability with Undersampling for Unbalanced Classification*, IEEE SSCI 2015 (ULB Machine Learning Group, Credit Card Fraud Detection dataset)
