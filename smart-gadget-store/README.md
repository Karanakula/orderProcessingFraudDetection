# Event-Driven Order Processing for an Online Smart Gadget Store

A production-grade, fully serverless, event-driven system built on AWS using
AWS SAM. Services are decoupled and communicate **asynchronously** via
Amazon EventBridge. Failures are isolated with SQS dead-letter queues and
every function is observable through CloudWatch.

> Stack: **Node.js 20**, **AWS Lambda**, **API Gateway**, **DynamoDB**,
> **EventBridge**, **SNS**, **SQS**, **CloudWatch**, deployed via
> **AWS SAM** and CI/CD (CodeBuild + GitHub Actions).

---

## 1. Architecture

```
 Client ──► API Gateway ──► Order Service (Lambda)
                                 │
                                 │  PutItem
                                 ▼
                            DynamoDB (Orders)
                                 │
                                 │  PutEvents ("OrderCreated")
                                 ▼
                       ┌── EventBridge (custom bus) ──┐
                       │                              │
              ┌────────┴────────┐            ┌────────┴────────┐
              ▼                 ▼            ▼                 ▼
   Payment Service      Notification Svc   Inventory Svc    (future svc)
     (Lambda)              (Lambda)          (Lambda)
        │                     │                 │
 "PaymentProcessed"           ▼           "InventoryReserved"
 "PaymentFailed"             SNS ──► email/SMS  "InventoryFailed"
        │
        └───────────► EventBridge ───────► Inventory Svc
                                             │
                                             ▼
                                    DynamoDB (Inventory)

 Every async consumer has an SQS DLQ; CloudWatch alarms watch DLQs + errors.
```

**Why event-driven?**

- **Decoupling** — the Order service does not know Payment exists. New
  consumers (Fraud, Analytics, Shipping) can be plugged in by adding a
  rule to the bus.
- **Asynchrony** — the API returns `201 Created` immediately; payment,
  inventory and notifications run in parallel in the background.
- **Resilience** — if Payment is down, events sit on the bus and are
  retried automatically, then land in the DLQ for inspection.

---

## 2. Project Structure

```
smart-gadget-store/
├── template.yaml                  # Full SAM / CloudFormation template
├── samconfig.toml                 # Default `sam deploy` parameters
├── buildspec.yml                  # AWS CodeBuild CI/CD pipeline
├── .github/workflows/deploy.yml   # GitHub Actions pipeline (alt.)
├── order-service/                 # Sync API (POST /orders, GET /orders/{id})
│   ├── index.js
│   └── package.json
├── payment-service/               # Async EventBridge consumer
│   ├── index.js
│   └── package.json
├── inventory-service/             # Async EventBridge consumer
│   ├── index.js
│   └── package.json
├── notification-service/          # Async consumer -> SNS fan-out
│   ├── index.js
│   └── package.json
└── events/                        # Sample payloads for `sam local invoke`
    ├── create-order.json
    └── payment-event.json
```

---

## 3. Event Contract

| Event Source        | Detail Type         | Emitted By         | Consumers                        |
| ------------------- | ------------------- | ------------------ | -------------------------------- |
| `order.service`     | `OrderCreated`      | Order Service      | Payment, Notification            |
| `payment.service`   | `PaymentProcessed`  | Payment Service    | Inventory, Notification          |
| `payment.service`   | `PaymentFailed`     | Payment Service    | Notification                     |
| `inventory.service` | `InventoryReserved` | Inventory Service  | Notification                     |
| `inventory.service` | `InventoryFailed`   | Inventory Service  | Notification                     |

Every event carries the full order object as its `detail` payload, which
keeps consumers self-contained (no secondary lookups required).

---

## 4. Prerequisites

- AWS account with admin (or equivalent) credentials
- AWS CLI v2 configured (`aws configure`)
- AWS SAM CLI ≥ 1.115 (`brew install aws-sam-cli` or `pip install aws-sam-cli`)
- Node.js 20
- An S3 bucket for SAM artifacts (e.g. `smart-gadget-sam-artifacts`):
  ```bash
  aws s3 mb s3://smart-gadget-sam-artifacts --region us-east-1
  ```

---

## 5. Build & Deploy

```bash
# 1. install per-service dependencies
for svc in order-service payment-service inventory-service notification-service; do
  (cd "$svc" && npm install)
done

# 2. build the SAM app
sam build

# 3. first-time guided deploy (saves answers to samconfig.toml)
sam deploy --guided \
  --parameter-overrides StageName=dev NotificationEmail=you@example.com

# subsequent deploys (uses samconfig.toml)
sam deploy
```

After the first deploy, **confirm the email SNS subscription** that AWS
sends to the address you supplied — otherwise notifications are discarded.

### Outputs

`sam deploy` prints these, e.g.:

```
ApiBaseUrl           = https://abc123.execute-api.us-east-1.amazonaws.com/dev
EventBusName         = smart-gadget-order-bus-dev
OrdersTableName      = Orders-dev
InventoryTableName   = Inventory-dev
NotificationTopicArn = arn:aws:sns:us-east-1:...:order-notifications-dev
```

### Seed the inventory table (one-time)

```bash
aws dynamodb put-item --table-name Inventory-dev --item '{
  "productId": {"S":"gadget-001"},
  "name":      {"S":"Smart Watch"},
  "stock":     {"N":"25"},
  "price":     {"N":"199.99"}
}'
aws dynamodb put-item --table-name Inventory-dev --item '{
  "productId": {"S":"gadget-002"},
  "name":      {"S":"Wireless Earbuds"},
  "stock":     {"N":"40"},
  "price":     {"N":"89.50"}
}'
```

---

## 6. Try It

```bash
API=https://abc123.execute-api.us-east-1.amazonaws.com/dev

curl -X POST "$API/orders" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: demo-001" \
  -d '{
    "customerId": "cust-123",
    "paymentMethod": "CARD",
    "items": [
      {"productId":"gadget-001","name":"Smart Watch","price":199.99,"quantity":1},
      {"productId":"gadget-002","name":"Wireless Earbuds","price":89.50,"quantity":2}
    ]
  }'

# Fetch it later
curl "$API/orders/<orderId>"
```

Tail the logs in real time:

```bash
sam logs -n OrderServiceFunction     --stack-name smart-gadget-store-dev --tail
sam logs -n PaymentServiceFunction   --stack-name smart-gadget-store-dev --tail
sam logs -n InventoryServiceFunction --stack-name smart-gadget-store-dev --tail
```

---

## 7. Local Testing

```bash
# Invoke the Order Service with a fake API Gateway event
sam local invoke OrderServiceFunction -e events/create-order.json

# Invoke the Payment Service with a fake EventBridge event
sam local invoke PaymentServiceFunction -e events/payment-event.json

# Run the API locally
sam local start-api
```

---

## 8. CI/CD

**CodeBuild** — commit `buildspec.yml` alongside the code and create a
CodeBuild project pointed at your repo. Configure the build-role with
`AWSLambda_FullAccess`, `AmazonAPIGatewayAdministrator`, `IAMFullAccess`,
`AmazonDynamoDBFullAccess`, `AmazonEventBridgeFullAccess`,
`AmazonSNSFullAccess`, `AmazonSQSFullAccess`, `AWSCloudFormationFullAccess`.

**GitHub Actions** — add these repository secrets:

| Secret                  | Purpose                                 |
| ----------------------- | --------------------------------------- |
| `AWS_ACCESS_KEY_ID`     | IAM user with SAM deploy permissions     |
| `AWS_SECRET_ACCESS_KEY` | ^^                                       |
| `NOTIFICATION_EMAIL`    | Email subscribed to the SNS topic        |

Push to `main` to trigger `.github/workflows/deploy.yml`.

---

## 9. Real-World Best Practices Applied

| Concern           | Implementation                                                                |
| ----------------- | ----------------------------------------------------------------------------- |
| **Decoupling**    | Services communicate only via EventBridge, never call each other directly.    |
| **Idempotency**   | `Idempotency-Key` header in `POST /orders`; conditional `UpdateItem` guards in Payment and Inventory. |
| **Retries**       | EventBridge rule-level `RetryPolicy` (2 retries, 1 h max) + Lambda async retries. |
| **DLQ**           | Each async Lambda has its own SQS DLQ with a 14-day retention.                |
| **Atomic stock**  | DynamoDB conditional updates (`stock >= :q`) prevent oversell under concurrency. |
| **Observability** | X-Ray tracing on every function + CloudWatch alarms on Lambda errors & DLQ depth. |
| **Least privilege** | SAM-managed IAM policies scoped per resource (`DynamoDBCrudPolicy`, etc.).   |
| **Pay-per-use**   | DynamoDB on-demand, Lambda, EventBridge — zero idle cost.                     |
| **Recoverable**   | Point-in-time recovery enabled on DynamoDB; streams emit change records.      |
| **Per-stage env** | Single `StageName` parameter produces isolated dev/staging/prod stacks.       |

---

## 10. Common Mistakes to Avoid

1. **Calling services synchronously from Lambda to Lambda.** You lose all
   the benefits of an event-driven design. Always publish an event.
2. **Publishing to the default event bus.** Rules on the default bus also
   see AWS service events — noisy and accident-prone. Use a named bus.
3. **Forgetting the `Source`/`DetailType` filter** on a rule. Without it,
   *every* event on the bus will invoke your Lambda.
4. **No idempotency.** EventBridge guarantees *at-least-once* delivery,
   so every consumer must tolerate duplicate events.
5. **No DLQ.** A failing event eventually disappears. Always attach a DLQ
   to async Lambdas (and alarm on DLQ depth).
6. **Tight-coupled payloads.** Put enough data on the event so consumers
   don’t need to call the Orders table — but version it (`v1`) so you can
   evolve the schema safely.
7. **Wildcard IAM policies (`*`)**. Let SAM generate scoped policies per
   resource — much closer to least privilege.
8. **Silent SNS emails.** Until the recipient confirms the subscription,
   every publish succeeds and every email is discarded.
9. **Unbounded retries.** Cap `MaximumRetryAttempts` and DLQ depth; page
   on-call when the DLQ starts filling.
10. **Deploying from a laptop only.** Always have a repeatable CI/CD
    pipeline — the project ships both `buildspec.yml` and a GitHub Actions
    workflow.

---

## 11. Cleanup

```bash
sam delete --stack-name smart-gadget-store-dev
```

This removes every resource created by the stack.
