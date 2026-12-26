import express from "express";
import swaggerUi from "swagger-ui-express";
import { config } from "./config.js";
import { errorHandler } from "./errors.js";
import { router } from "./routes.js";
import { initTrackingSubscriber } from "./tracking.js";
import { startDispatchWorker } from "./dispatch.js";

const app = express();

// Capture raw body specifically for HMAC-SHA256 webhook signature verification
app.use(
  express.json({
    verify: (req: any, _res, buf) => {
      req.rawBody = buf;
    },
  })
);

app.get("/", (_req, res) => {
  res.redirect("/docs");
});

app.get("/health", (_req, res) => {
  res.status(200).json({ status: "ok", timestamp: new Date().toISOString() });
});

const openapiSpec = {
  openapi: "3.0.3",
  info: {
    title: "Tomato Live API",
    version: "1.0.0",
    description:
      "Real-time food delivery backend with async dispatch, Redis GEO tracking, SSE updates, HMAC-SHA256 payment webhooks, and grounded AI support.",
  },
  servers: [{ url: "/" }],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: "http",
        scheme: "bearer",
        bearerFormat: "JWT",
      },
    },
  },
  security: [{ bearerAuth: [] }],
  paths: {
    "/health": {
      get: {
        summary: "Service health check",
        security: [],
        responses: {
          "200": { description: "Service is healthy" },
        },
      },
    },
    "/api/eval/actors": {
      post: {
        summary: "Eval test hook to seed actors",
        security: [],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { type: "object" },
              example: {
                riders: 2,
                restaurants: 1,
                customers: 1,
                near: { lat: 12.9716, lng: 77.5946 },
                rider_capacity: 2,
              },
            },
          },
        },
        responses: {
          "201": { description: "Seeded riders, restaurants, and customers with JWT tokens" },
        },
      },
    },
    "/api/orders": {
      post: {
        summary: "Create order (Idempotency-Key required)",
        parameters: [
          {
            name: "Idempotency-Key",
            in: "header",
            required: true,
            schema: { type: "string" },
            description: "Unique key to make order creation idempotent",
          },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { type: "object" },
              example: {
                restaurant_id: "00000000-0000-0000-0000-000000000000",
                items: [{ name: "Paneer Tikka", qty: 1, price_paise: 25000 }],
                total: 250,
                drop: { lat: 12.975, lng: 77.599 },
              },
            },
          },
        },
        responses: {
          "201": { description: "Order created" },
          "200": { description: "Existing order returned (idempotent replay)" },
          "400": { description: "Validation error" },
          "401": { description: "Unauthorized" },
        },
      },
    },
    "/api/orders/{id}": {
      get: {
        summary: "Get order details",
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string" },
            description: "Order UUID",
          },
        ],
        responses: {
          "200": { description: "Order details (includes id, status, total)" },
          "404": { description: "Order not found" },
        },
      },
    },
    "/api/orders/{id}/status": {
      post: {
        summary: "Transition order status",
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string" },
            description: "Order UUID",
          },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { type: "object" },
              example: { status: "ACCEPTED" },
            },
          },
        },
        responses: {
          "200": { description: "Order status updated" },
          "403": { description: "Forbidden (role not allowed for transition)" },
          "409": { description: "Illegal transition or payment required" },
        },
      },
    },
    "/api/orders/{id}/track": {
      get: {
        summary: "SSE realtime tracking stream (test with curl -N)",
        security: [],
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string" },
            description: "Order UUID",
          },
        ],
        responses: {
          "200": { description: "text/event-stream tracking updates" },
        },
      },
    },
    "/api/riders/{id}/location": {
      post: {
        summary: "Update rider location (Redis GEO)",
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string" },
            description: "Rider UUID",
          },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { type: "object" },
              example: { lat: 12.972, lng: 77.595 },
            },
          },
        },
        responses: {
          "200": { description: "Rider location updated" },
        },
      },
    },
    "/api/riders/{id}/offers": {
      get: {
        summary: "List pending dispatch offers for rider",
        security: [],
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string" },
            description: "Rider UUID",
          },
        ],
        responses: {
          "200": { description: "List of pending dispatch offers" },
        },
      },
    },
    "/api/riders/{id}/offers/{offerId}/accept": {
      post: {
        summary: "Accept dispatch offer atomically",
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string" },
            description: "Rider UUID",
          },
          {
            name: "offerId",
            in: "path",
            required: true,
            schema: { type: "string" },
            description: "Offer UUID",
          },
        ],
        responses: {
          "200": { description: "Offer accepted and order assigned" },
          "409": { description: "Offer expired, already assigned, or rider at capacity" },
        },
      },
    },
    "/api/payments/webhook": {
      post: {
        summary: "Signed payment webhook (HMAC-SHA256)",
        security: [],
        parameters: [
          {
            name: "X-Signature",
            in: "header",
            required: true,
            schema: { type: "string" },
            description: "Format: t=<unix_timestamp>,v1=<hmac_sha256_hex> signed over <ts>.<rawBody>",
          },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { type: "object" },
              example: {
                id: "evt_001",
                type: "payment.succeeded",
                data: {
                  order_id: "00000000-0000-0000-0000-000000000000",
                  amount: 250,
                },
              },
            },
          },
        },
        responses: {
          "200": { description: "Webhook processed" },
          "401": { description: "Invalid signature" },
        },
      },
    },
    "/api/support/ask": {
      post: {
        summary: "Grounded AI support endpoint",
        security: [],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { type: "object" },
              example: {
                order_id: "00000000-0000-0000-0000-000000000000",
                question: "Where is my order?",
              },
            },
          },
        },
        responses: {
          "200": { description: "Grounded support response" },
        },
      },
    },
  },
};

const SWAGGER_CDN = "https://cdn.jsdelivr.net/npm/swagger-ui@5.36.0/dist";

app.use(
  "/docs",
  swaggerUi.serve,
  swaggerUi.setup(openapiSpec, {
    customCssUrl: `${SWAGGER_CDN}/swagger-ui.css`,
    customJs: [
      `${SWAGGER_CDN}/swagger-ui-bundle.js`,
      `${SWAGGER_CDN}/swagger-ui-standalone-preset.js`,
    ],
  })
);

app.use(router);
app.use(errorHandler);

async function bootstrap() {
  await initTrackingSubscriber();
  await startDispatchWorker();

  const server = app.listen(config.port, () => {
    console.log(`Tomato Live API listening on http://localhost:${config.port} (docs: /docs)`);
  });

  const shutdown = () => {
    console.log("Shutting down Tomato Live API...");
    server.close(() => process.exit(0));
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (!process.env.VERCEL) {
  bootstrap().catch((err) => {
    console.error("Failed to start server:", err);
    process.exit(1);
  });
}

export default app;
