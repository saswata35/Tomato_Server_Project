import crypto from "node:crypto";
const BASE = process.env.BASE_URL ?? "http://localhost:3000";
const SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? "whsec_aiopen_r2_test";
const LAT = 20.0 + Math.random() * 5;
const LNG = 80.0 + Math.random() * 5;

async function req(path: string, opts: RequestInit = {}) {
  const res = await fetch(`${BASE}${path}`, {
    ...opts,
    headers: { "Content-Type": "application/json", ...(opts.headers ?? {}) },
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}
function sign(body: string) {
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac("sha256", SECRET).update(`${t}.${body}`).digest("hex");
  return `t=${t},v1=${v1}`;
}

const seed = await req("/api/eval/actors", {
  method: "POST",
  body: JSON.stringify({
    riders: 1, restaurants: 1, customers: 1,
    near: { lat: LAT, lng: LNG },
    rider_capacity: 2,
  }),
});
const rider = seed.data.riders[0];
const rest = seed.data.restaurants[0];
const cust = seed.data.customers[0];

async function createReadyOrder(idx: number) {
  const o = await req("/api/orders", {
    method: "POST",
    headers: { Authorization: `Bearer ${cust.token}`, "Idempotency-Key": `batch-${Date.now()}-${idx}` },
    body: JSON.stringify({
      restaurant_id: rest.id, total: 200, items: [],
      pickup: { lat: LAT + idx * 0.001, lng: LNG },
      drop:   { lat: LAT + 0.008 + idx * 0.001, lng: LNG + 0.005 },
    }),
  });
  const wh = JSON.stringify({ id: `evt_batch_${Date.now()}_${idx}`, type: "payment.succeeded", data: { order_id: o.data.id, amount: 200 } });
  await req("/api/payments/webhook", { method: "POST", headers: { "X-Signature": sign(wh) }, body: wh });
  await req(`/api/orders/${o.data.id}/status`, { method: "POST", headers: { Authorization: `Bearer ${rest.token}` }, body: JSON.stringify({ status: "ACCEPTED" }) });
  await req(`/api/orders/${o.data.id}/status`, { method: "POST", headers: { Authorization: `Bearer ${rest.token}` }, body: JSON.stringify({ status: "READY" }) });
  return o.data.id;
}

const order1 = await createReadyOrder(1);
await new Promise((r) => setTimeout(r, 2000));
const offers1 = await req(`/api/riders/${rider.id}/offers`);
console.log("Order 1 offers:", offers1.data.offers);

if (offers1.data.offers[0]) {
  await req(`/api/riders/${rider.id}/offers/${offers1.data.offers[0].offer_id}/accept`, {
    method: "POST", headers: { Authorization: `Bearer ${rider.token}` },
  });
}

const order2 = await createReadyOrder(2);
await new Promise((r) => setTimeout(r, 2000));
const offers2 = await req(`/api/riders/${rider.id}/offers`);
console.log("Order 2 batched offers:", offers2.data.offers);
console.log("Expected same rider_id:", rider.id, "orders:", { order1, order2 });
