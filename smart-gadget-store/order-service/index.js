"use strict";

/**
 * ORDER SERVICE
 * -------------
 * - Exposed via API Gateway (POST /orders, GET /orders/{orderId}).
 * - Persists the order to DynamoDB.
 * - Publishes an "OrderCreated" event onto the custom EventBridge bus.
 *
 * Idempotency: clients may supply an `Idempotency-Key` header. If the same
 * key is seen again the existing order is returned instead of creating a
 * duplicate.
 */

const { DynamoDBClient } = require("@aws-sdk/client-dynamodb");
const {
  DynamoDBDocumentClient,
  PutCommand,
  GetCommand,
  QueryCommand,
} = require("@aws-sdk/lib-dynamodb");
const {
  EventBridgeClient,
  PutEventsCommand,
} = require("@aws-sdk/client-eventbridge");
const { randomUUID } = require("crypto");

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const eb = new EventBridgeClient({});

const ORDERS_TABLE = process.env.ORDERS_TABLE;
const EVENT_BUS_NAME = process.env.EVENT_BUS_NAME;

const respond = (statusCode, body) => ({
  statusCode,
  headers: {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
  },
  body: JSON.stringify(body),
});

exports.handler = async (event) => {
  console.log("OrderService event:", JSON.stringify(event));

  try {
    const method = event.httpMethod;
    const path = event.resource;

    if (method === "POST" && path === "/orders") {
      return await createOrder(event);
    }
    if (method === "GET" && path === "/orders/{orderId}") {
      return await getOrder(event);
    }
    return respond(404, { message: "Not Found" });
  } catch (err) {
    console.error("OrderService error:", err);
    return respond(500, { message: "Internal Server Error", error: err.message });
  }
};

async function createOrder(event) {
  const body = safeJson(event.body);
  if (!body) return respond(400, { message: "Invalid JSON body" });

  const { customerId, items, paymentMethod } = body;
  if (!customerId || !Array.isArray(items) || items.length === 0) {
    return respond(400, {
      message: "customerId and a non-empty items[] array are required",
    });
  }

  // ---- Idempotency check ------------------------------------------------
  const idempotencyKey =
    event.headers?.["Idempotency-Key"] ||
    event.headers?.["idempotency-key"] ||
    null;

  if (idempotencyKey) {
    const existing = await ddb.send(
      new QueryCommand({
        TableName: ORDERS_TABLE,
        IndexName: undefined,
        KeyConditionExpression: "orderId = :id",
        ExpressionAttributeValues: { ":id": idempotencyKey },
      }),
    ).catch(() => null);
    if (existing && existing.Items && existing.Items.length > 0) {
      return respond(200, { message: "duplicate request", order: existing.Items[0] });
    }
  }

  // ---- Build and store the order ---------------------------------------
  const orderId = idempotencyKey || randomUUID();
  const totalAmount = items.reduce(
    (sum, i) => sum + Number(i.price || 0) * Number(i.quantity || 1),
    0,
  );

  const order = {
    orderId,
    customerId,
    items,
    paymentMethod: paymentMethod || "CARD",
    totalAmount,
    status: "PENDING",
    createdAt: new Date().toISOString(),
  };

  await ddb.send(
    new PutCommand({
      TableName: ORDERS_TABLE,
      Item: order,
      ConditionExpression: "attribute_not_exists(orderId)",
    }),
  );

  // ---- Publish OrderCreated event --------------------------------------
  await eb.send(
    new PutEventsCommand({
      Entries: [
        {
          EventBusName: EVENT_BUS_NAME,
          Source: "order.service",
          DetailType: "OrderCreated",
          Detail: JSON.stringify(order),
        },
      ],
    }),
  );

  return respond(201, { message: "Order created", order });
}

async function getOrder(event) {
  const orderId = event.pathParameters?.orderId;
  if (!orderId) return respond(400, { message: "orderId is required" });

  const res = await ddb.send(
    new GetCommand({ TableName: ORDERS_TABLE, Key: { orderId } }),
  );
  if (!res.Item) return respond(404, { message: "Order not found" });
  return respond(200, res.Item);
}

function safeJson(raw) {
  try {
    return JSON.parse(raw || "{}");
  } catch {
    return null;
  }
}
