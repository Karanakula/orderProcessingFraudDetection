"use strict";

/**
 * INVENTORY SERVICE
 * -----------------
 * Triggered by "PaymentProcessed" events. Atomically decrements stock in
 * the Inventory table using DynamoDB conditional writes. Publishes either
 * "InventoryReserved" or "InventoryFailed" events.
 *
 * Idempotency: we include the orderId in the update's condition so the
 * same order can't reserve stock twice.
 */

const { DynamoDBClient } = require("@aws-sdk/client-dynamodb");
const {
  DynamoDBDocumentClient,
  UpdateCommand,
} = require("@aws-sdk/lib-dynamodb");
const {
  EventBridgeClient,
  PutEventsCommand,
} = require("@aws-sdk/client-eventbridge");

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const eb = new EventBridgeClient({});

const INVENTORY_TABLE = process.env.INVENTORY_TABLE;
const ORDERS_TABLE = process.env.ORDERS_TABLE;
const EVENT_BUS_NAME = process.env.EVENT_BUS_NAME;

exports.handler = async (event) => {
  console.log("InventoryService event:", JSON.stringify(event));
  const order = event.detail;
  if (!order || !order.orderId || !Array.isArray(order.items)) {
    throw new Error("Invalid event payload: order items missing");
  }

  const reservedItems = [];

  try {
    for (const item of order.items) {
      await reserveOne(order.orderId, item);
      reservedItems.push(item);
    }
  } catch (err) {
    console.error("Inventory reservation failed:", err.message);
    await rollback(order.orderId, reservedItems);
    await publish("InventoryFailed", { ...order, reason: err.message });

    await ddb.send(
      new UpdateCommand({
        TableName: ORDERS_TABLE,
        Key: { orderId: order.orderId },
        UpdateExpression: "SET #s = :s",
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: { ":s": "INVENTORY_FAILED" },
      }),
    );
    return { status: "INVENTORY_FAILED" };
  }

  await ddb.send(
    new UpdateCommand({
      TableName: ORDERS_TABLE,
      Key: { orderId: order.orderId },
      UpdateExpression: "SET #s = :s, fulfilledAt = :t",
      ExpressionAttributeNames: { "#s": "status" },
      ExpressionAttributeValues: {
        ":s": "FULFILLED",
        ":t": new Date().toISOString(),
      },
    }),
  );

  await publish("InventoryReserved", { ...order, status: "FULFILLED" });
  return { orderId: order.orderId, status: "FULFILLED" };
};

async function reserveOne(orderId, item) {
  const qty = Number(item.quantity || 1);
  await ddb.send(
    new UpdateCommand({
      TableName: INVENTORY_TABLE,
      Key: { productId: item.productId },
      UpdateExpression:
        "SET stock = stock - :q, reservedOrders = list_append(if_not_exists(reservedOrders, :empty), :order)",
      ConditionExpression:
        "attribute_exists(productId) AND stock >= :q AND NOT contains(reservedOrders, :oid)",
      ExpressionAttributeValues: {
        ":q": qty,
        ":oid": orderId,
        ":order": [orderId],
        ":empty": [],
      },
    }),
  );
}

async function rollback(orderId, reservedItems) {
  for (const item of reservedItems) {
    try {
      await ddb.send(
        new UpdateCommand({
          TableName: INVENTORY_TABLE,
          Key: { productId: item.productId },
          UpdateExpression: "SET stock = stock + :q",
          ExpressionAttributeValues: { ":q": Number(item.quantity || 1) },
        }),
      );
    } catch (e) {
      console.error("Rollback failed for", item.productId, e.message);
    }
  }
}

async function publish(detailType, detail) {
  await eb.send(
    new PutEventsCommand({
      Entries: [
        {
          EventBusName: EVENT_BUS_NAME,
          Source: "inventory.service",
          DetailType: detailType,
          Detail: JSON.stringify(detail),
        },
      ],
    }),
  );
}
