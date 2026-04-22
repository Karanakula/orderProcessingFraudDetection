"use strict";

/**
 * NOTIFICATION SERVICE
 * --------------------
 * Subscribes to every meaningful order event on the custom EventBridge bus
 * and publishes a formatted message to the SNS topic. SNS then fans it
 * out to email, SMS, Slack, or any other subscriber.
 */

const { SNSClient, PublishCommand } = require("@aws-sdk/client-sns");

const sns = new SNSClient({});
const TOPIC_ARN = process.env.NOTIFICATION_TOPIC_ARN;

const TEMPLATES = {
  OrderCreated:      (o) => `Your order ${o.orderId} was received (total $${o.totalAmount}).`,
  PaymentProcessed:  (o) => `Payment successful for order ${o.orderId}. Preparing your gadgets!`,
  PaymentFailed:     (o) => `Payment failed for order ${o.orderId}. Please try again.`,
  InventoryReserved: (o) => `Great news! Order ${o.orderId} has been fulfilled and will ship soon.`,
  InventoryFailed:   (o) => `Sorry, one or more items in order ${o.orderId} are out of stock. You will be refunded.`,
};

exports.handler = async (event) => {
  console.log("NotificationService event:", JSON.stringify(event));

  const detailType = event["detail-type"];
  const order = event.detail || {};
  const template = TEMPLATES[detailType];

  if (!template) {
    console.log(`No template for ${detailType}, skipping notification.`);
    return { skipped: true };
  }

  const message = template(order);
  const subject = `[SmartGadgetStore] ${detailType} — Order ${order.orderId || "n/a"}`;

  await sns.send(
    new PublishCommand({
      TopicArn: TOPIC_ARN,
      Subject: subject.slice(0, 100),
      Message: message,
      MessageAttributes: {
        eventType: { DataType: "String", StringValue: detailType },
        customerId: {
          DataType: "String",
          StringValue: String(order.customerId || "unknown"),
        },
      },
    }),
  );

  return { notified: true, detailType, orderId: order.orderId };
};
