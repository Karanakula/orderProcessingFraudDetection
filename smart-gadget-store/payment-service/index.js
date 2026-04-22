"use strict";

/**
 * PAYMENT SERVICE
 * ---------------
 * Triggered asynchronously by EventBridge when an "OrderCreated" event is
 * published. Simulates payment processing and publishes either a
 * "PaymentProcessed" or "PaymentFailed" event.
 *
 * Idempotency: the DynamoDB update uses a conditional expression so that
 * retried events never charge a customer twice.
 */

const { DynamoDBClient } = require("@aws-sdk/client-dynamodb");
const {
  DynamoDBDocumentClient,
  GetCommand,
  UpdateCommand,
} = require("@aws-sdk/lib-dynamodb");
const {
  EventBridgeClient,
  PutEventsCommand,
} = require("@aws-sdk/client-eventbridge");

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const eb = new EventBridgeClient({});

const ORDERS_TABLE = process.env.ORDERS_TABLE;
const EVENT_BUS_NAME = process.env.EVENT_BUS_NAME;

exports.handler = async (event) => {
  console.log("PaymentService event:", JSON.stringify(event));
  const order = event.detail;
  if (!order || !order.orderId) {
    throw new Error("Invalid event payload: order.orderId missing");
  }

  // --- Idempotency guard ---------------------------------------------------
  const current = await ddb.send(
    new GetCommand({ TableName: ORDERS_TABLE, Key: { orderId: order.orderId } }),
  );
  if (!current.Item) {
    throw new Error(`Order ${order.orderId} not found`);
  }
  if (current.Item.status !== "PENDING") {
    console.log(`Order ${order.orderId} already ${current.Item.status}; skipping.`);
    return { skipped: true };
  }

  // --- Simulate a payment gateway call -------------------------------------
  const success = simulatePaymentGateway(order);
  const nextStatus = success ? "PAID" : "PAYMENT_FAILED";
  const detailType = success ? "PaymentProcessed" : "PaymentFailed";
  const paidAt = new Date().toISOString();

  try {
    await ddb.send(
      new UpdateCommand({
        TableName: ORDERS_TABLE,
        Key: { orderId: order.orderId },
        UpdateExpression: "SET #s = :next, paidAt = :t",
        ConditionExpression: "#s = :pending",
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: {
          ":next": nextStatus,
          ":t": paidAt,
          ":pending": "PENDING",
        },
      }),
    );
  } catch (err) {
    if (err.name === "ConditionalCheckFailedException") {
      console.log(`Order ${order.orderId} was already updated; skipping.`);
      return { skipped: true };
    }
    throw err;
  }

  await eb.send(
    new PutEventsCommand({
      Entries: [
        {
          EventBusName: EVENT_BUS_NAME,
          Source: "payment.service",
          DetailType: detailType,
          Detail: JSON.stringify({
            ...order,
            status: nextStatus,
            paidAt,
          }),
        },
      ],
    }),
  );

  console.log(`Order ${order.orderId} -> ${nextStatus}`);
  return { orderId: order.orderId, status: nextStatus };
};

/**
 * Stub for a real payment gateway (Stripe, Braintree, etc.).
 * Fails ~10% of the time so we can exercise the retry + DLQ path.
 */
function simulatePaymentGateway(order) {
  if (order.paymentMethod === "INVALID") return false;
  return Math.random() > 0.1;
}
