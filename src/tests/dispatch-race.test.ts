import assert from "node:assert/strict";
import crypto from "node:crypto";

const BASE_URL = process.env.BASE_URL ?? "http://localhost:3000";

async function jsonPost(path: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${BASE_URL}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function run() {
  const lat = 20.0 + Math.random() * 5;
  const lng = 80.0 + Math.random() * 5;

  console.log("1. Seeding actors...");
  const seedRes = await jsonPost("/api/eval/actors", {
    riders: 2,
    restaurants: 1,
    customers: 1,
    near: { lat, lng },
    rider_capacity: 1,
  });
  assert.equal(seedRes.status, 201, `Expected 201 from /api/eval/actors, got ${seedRes.status}`);

  const { riders, restaurants, customers } = seedRes.data;
  const custToken = customers[0].token;
  const restId = restaurants[0].id;
  const restToken = restaurants[0].token;

  // Ping both riders at isolated coordinates so they are online in Redis GEO
  for (const r of riders) {
    const locRes = await jsonPost(
      `/api/riders/${r.id}/location`,
      { lat, lng },
      { Authorization: `Bearer ${r.token}` }
    );
    assert.equal(locRes.status, 200, `Expected 200 from location ping, got ${locRes.status}`);
  }

  // Create order
  const orderRes = await jsonPost(
    "/api/orders",
    {
      restaurant_id: restId,
      items: [{ name: "Race Test Dish", qty: 1, price_paise: 15000 }],
      total: 150,
      drop: { lat: lat + 0.004, lng: lng + 0.004 },
    },
    {
      Authorization: `Bearer ${custToken}`,
      "Idempotency-Key": `race-${Date.now()}`,
    }
  );
  assert.equal(orderRes.status, 201, `Expected 201 from /api/orders, got ${orderRes.status}`);
  const orderId = orderRes.data.id;

  // Send signed webhook
  const secret = process.env.PAYMENT_WEBHOOK_SECRET ?? "whsec_aiopen_r2_test";
  const ts = Math.floor(Date.now() / 1000);
  const whBody = JSON.stringify({
    id: `evt_race_${Date.now()}`,
    type: "payment.succeeded",
    data: { order_id: orderId, status: "SUCCEEDED" },
  });
  const sig = crypto.createHmac("sha256", secret).update(`${ts}.${whBody}`).digest("hex");

  const whRes = await fetch(`${BASE_URL}/api/payments/webhook`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Signature": `t=${ts},v1=${sig}`,
    },
    body: whBody,
  });
  assert.equal(whRes.status, 200, `Webhook should return 200, got ${whRes.status}`);

  // Transition to ACCEPTED and READY using restaurant token
  const acceptRes = await jsonPost(
    `/api/orders/${orderId}/status`,
    { status: "ACCEPTED" },
    { Authorization: `Bearer ${restToken}` }
  );
  assert.equal(acceptRes.status, 200, `Expected 200 for ACCEPTED, got ${acceptRes.status}`);

  const readyRes = await jsonPost(
    `/api/orders/${orderId}/status`,
    { status: "READY" },
    { Authorization: `Bearer ${restToken}` }
  );
  assert.equal(readyRes.status, 200, `Expected 200 for READY, got ${readyRes.status}`);

  // Wait up to 10s for dispatch worker to generate an offer for either seeded rider
  let matchedOfferId: string | null = null;
  let winningRider = riders[0];
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 500));
    for (const r of riders) {
      const offersRes = await fetch(`${BASE_URL}/api/riders/${r.id}/offers`);
      const offersData = await offersRes.json();
      const match = (offersData.offers ?? []).find((o: any) => o.order_id === orderId);
      if (match) {
        matchedOfferId = match.offer_id;
        winningRider = r;
        break;
      }
    }
    if (matchedOfferId) break;
  }
  assert.ok(matchedOfferId, `Expected an offer for a seeded rider on order ${orderId}`);

  // Fire 5 parallel accept attempts on the exact same offer
  console.log("2. Firing 5 concurrent accept requests...");
  const results = await Promise.all(
    Array.from({ length: 5 }, () =>
      fetch(`${BASE_URL}/api/riders/${winningRider.id}/offers/${matchedOfferId}/accept`, {
        method: "POST",
        headers: { Authorization: `Bearer ${winningRider.token}` },
      })
    )
  );

  const okCount = results.filter((r) => r.status === 200).length;
  const conflictCount = results.filter((r) => r.status === 409).length;

  assert.equal(okCount, 1, `Expected exactly 1 winner, got ${okCount}`);
  assert.equal(conflictCount, 4, `Expected 4 conflicts (409), got ${conflictCount}`);

  // Verify order has rider_id assigned
  const verifyRes = await fetch(`${BASE_URL}/api/orders/${orderId}`, {
    headers: { Authorization: `Bearer ${custToken}` },
  });
  const verifyOrder = await verifyRes.json();
  assert.equal(verifyOrder.rider_id, winningRider.id, "Order rider_id must match winning rider");

  console.log("PASS: 1 accept succeeded, 4 returned 409, rider_id persisted.");
}

run().catch((err) => {
  console.error("FAIL:", err);
  process.exit(1);
});
