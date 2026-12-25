import crypto from "node:crypto";

const BASE = process.env.BASE_URL ?? "http://localhost:3000";
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? "whsec_aiopen_r2_test";

async function req(path: string, opts: RequestInit = {}) {
  const res = await fetch(`${BASE}${path}`, {
    ...opts,
    headers: { "Content-Type": "application/json", ...(opts.headers ?? {}) },
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

function signWebhook(bodyStr: string) {
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac("sha256", WEBHOOK_SECRET).update(`${t}.${bodyStr}`).digest("hex");
  return `t=${t},v1=${v1}`;
}

async function run() {
  console.log("Seeding 100 riders, 10 restaurants, 50 customers...");
  const seed = await req("/api/eval/actors", {
    method: "POST",
    body: JSON.stringify({
      riders: 100,
      restaurants: 10,
      customers: 50,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: 2,
    }),
  });
  const { riders, restaurants, customers } = seed.data;

  // Background rider pings
  const pingInterval = setInterval(() => {
    riders.slice(0, 100).forEach((r: any) => {
      req(`/api/riders/${r.id}/location`, {
        method: "POST",
        headers: { Authorization: `Bearer ${r.token}` },
        body: JSON.stringify({
          lat: 12.9716 + (Math.random() - 0.5) * 0.01,
          lng: 77.5946 + (Math.random() - 0.5) * 0.01,
        }),
      }).catch(() => {});
    });
  }, 5000);

  console.log("Creating 200 orders, paying via webhook, marking READY...");
  await Promise.all(
    Array.from({ length: 200 }).map(async (_, i) => {
      const cust = customers[i % customers.length];
      const rest = restaurants[i % restaurants.length];
      const created = await req("/api/orders", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${cust.token}`,
          "Idempotency-Key": `sim-order-${Date.now()}-${i}`,
        },
        body: JSON.stringify({ restaurant_id: rest.id, total: 250 + (i % 5) * 50, items: [] }),
      });
      const orderId = created.data.id;
      const whBody = JSON.stringify({
        id: `evt_sim_${Date.now()}_${i}`,
        type: "payment.succeeded",
        data: { order_id: orderId, amount: created.data.total },
      });
      await req("/api/payments/webhook", {
        method: "POST",
        headers: { "X-Signature": signWebhook(whBody) },
        body: whBody,
      });
      await req(`/api/orders/${orderId}/status`, {
        method: "POST",
        headers: { Authorization: `Bearer ${rest.token}` },
        body: JSON.stringify({ status: "ACCEPTED" }),
      });
      await req(`/api/orders/${orderId}/status`, {
        method: "POST",
        headers: { Authorization: `Bearer ${rest.token}` },
        body: JSON.stringify({ status: "READY" }),
      });
    })
  );

  clearInterval(pingInterval);
  console.log("Simulation finished: 200 orders pushed to READY.");
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
